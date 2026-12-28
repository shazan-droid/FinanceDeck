import { verifyFirebaseRequest, verifyProMember } from '../../_shared/auth';
import { errorResponse, jsonResponse, readJsonBody, type PagesContext } from '../../_shared/http';
import { todayIso } from '../../_shared/market';

const STATEMENT_CATEGORIES = new Set([
  'Allowance / Stipend',
  'HESLB / Scholarship',
  'Part-time / Freelance',
  'Business / Side hustle',
  'Salary',
  'Business income',
  'Gifts received',
  'Investment income',
  'Other income',
  'Investment sale',
  'Hostel / Rent',
  'Rent',
  'Food & meals',
  'Food & groceries',
  'Transport',
  'Data & WiFi',
  'Tuition & fees',
  'Books & supplies',
  'Utilities',
  'Utilities & data',
  'Education',
  'Health',
  'Social & outings',
  'Charity',
  'Family support',
  'Loan repayment',
  'Savings / Investment',
  'Investment purchase',
  'Other',
]);
const VALID_ACTIVITIES = new Set(['operating', 'investing', 'financing']);
const VALID_BALANCE_TYPES = new Set([
  'Cash in bank',
  'Cash in hand',
  'Receivable',
  'Payable',
  'Property',
  'Loan',
  'Other',
]);
const VALID_HOLDING_KINDS = new Set(['DSE Stock', 'ETF', 'Bond', 'Fund', 'Stock', 'Other']);
const VALID_TARGET_SECTIONS = new Set([
  'cashflow',
  'current_asset',
  'current_liability',
  'longterm_asset',
  'longterm_liability',
  'holding',
]);
const STATEMENT_BINARY_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);
const STATEMENT_TEXT_MIMES = new Set([
  'text/csv',
  'text/plain',
  'application/csv',
  'application/vnd.ms-excel',
]);

function normalizeIsoDate(raw: unknown): string {
  if (typeof raw !== 'string') return todayIso();
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return todayIso();
}

function decodeBase64Text(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function randomHex(byteCount = 3): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { user, response } = await verifyFirebaseRequest(context.request);
  if (response || !user) return response!;

  const proCheck = await verifyProMember(user, 'AI Statement Import');
  if (!proCheck.ok) return proCheck.response!;

  const apiKey = context.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return errorResponse(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Cloudflare Pages Settings -> Environment variables.',
      500
    );
  }

  let body: {
    filename?: string;
    mimeType?: string;
    dataBase64?: string;
    textContent?: string;
    bankNameHint?: string;
    existingTxKeys?: string[];
  };
  try {
    body = await readJsonBody(context.request, 9 * 1024 * 1024);
  } catch (e) {
    return errorResponse((e as Error).message || 'Invalid request payload.', 400);
  }

  const cleanName = typeof body.filename === 'string' ? body.filename.trim().slice(0, 200) : 'statement';
  const cleanMime = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
  const bankHint = typeof body.bankNameHint === 'string' ? body.bankNameHint.trim().slice(0, 80) : '';

  let extractedText = typeof body.textContent === 'string' ? body.textContent.trim() : '';
  let binaryPart: { inlineData: { mimeType: string; data: string } } | null = null;

  if (!extractedText) {
    if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
      return errorResponse(
        'Upload a bank statement file (PDF, CSV, TXT, PNG, JPG, WEBP) or paste statement text.',
        400
      );
    }
    const stripped = body.dataBase64.replace(/^data:[^;]+;base64,/, '');
    const estimatedBytes = Math.floor((stripped.length * 3) / 4);
    if (estimatedBytes === 0 || estimatedBytes > 6 * 1024 * 1024) {
      return errorResponse('Statement file must be non-empty and under 6 MB.', 400);
    }
    const isTextExt = /\.(csv|txt|tsv)$/i.test(cleanName);
    if (STATEMENT_TEXT_MIMES.has(cleanMime) || (!cleanMime && isTextExt)) {
      extractedText = decodeBase64Text(stripped).trim();
    } else if (STATEMENT_BINARY_MIMES.has(cleanMime)) {
      binaryPart = { inlineData: { mimeType: cleanMime, data: stripped } };
    } else if (cleanName.toLowerCase().endsWith('.pdf')) {
      binaryPart = { inlineData: { mimeType: 'application/pdf', data: stripped } };
    } else {
      return errorResponse('Unsupported file type. Upload PDF, CSV, TXT, PNG, JPG, or WEBP.', 400);
    }
  }

  if (extractedText.length > 250000) extractedText = extractedText.slice(0, 250000);

  const systemInstruction = `You are a meticulous financial analyst for FinanceDesk, a personal wealth ledger strictly in Tanzanian Shillings (TZS).
Extract every transaction or financial position from the provided bank, mobile money (Selcom, Stanbic, Tigo Pesa / Mixx by Yas, CRDB, NMB, M-Pesa), or brokerage statement and sort each line into the most accurate FinanceDesk section:

1. targetSection = "cashflow": Everyday inflows and outflows (Cash Flow Ledger).
   - activity:
     * "operating": Salary, business receipts, rent, groceries/food, utilities/LUKU/data/airtime, transport/fuel, health, education, charity/khums/sadaqah, family support, bank/mobile charges.
     * "investing": Purchases or sales of stocks (DSE/global), UTT AMIS funds, ETFs, bonds, land/property deposits.
     * "financing": Loan repayments, loan disbursements received, credit repayments, owner drawings/capital.
   - direction: "income" for credits/deposits/inflows, "expense" for debits/withdrawals/payments/charges.
   - category MUST be chosen from: Allowance / Stipend, HESLB / Scholarship, Part-time / Freelance, Business / Side hustle, Gifts received, Investment income, Other income, Investment sale, Hostel / Rent, Food & meals, Transport, Data & WiFi, Tuition & fees, Books & supplies, Utilities, Health, Social & outings, Charity, Loan repayment, Savings / Investment, Other.
2. targetSection = "holding": ONLY when the statement explicitly represents a custody/brokerage/UTT AMIS holding purchase or position with clear units and unit cost (set holdingSymbol, holdingKind, holdingUnits, holdingCost, holdingSource). If it's a normal bank transfer to a broker with no unit count, keep it in "cashflow" with activity="investing" and category="Investment purchase".
3. targetSection = "current_asset" / "current_liability" / "longterm_asset" / "longterm_liability": ONLY if the document explicitly lists ending receivables, payables, loans, or asset balances rather than cash movement lines.
4. All amounts MUST be positive numbers in TZS (convert/note in description if another currency appears, e.g., using ~2,650 TZS/USD if no statement FX rate is shown).
5. Also extract closingBalanceAmount (ending balance if visible) and statementFrom / statementTo dates (YYYY-MM-DD).
6. Rename cryptic descriptions into clean, readable names WITHOUT completely stripping recognizable details:
   - Remove noisy bank/POS codes, transaction references (TXN..., FT..., REF...), timestamps, card masks, and boilerplate ("POS PURCHASE", "MOBILE TRF DR", "EFT CR").
   - Keep the actual merchant, payee/recipient name, utility/service name, or short branch/location context intact in clean Title Case.
   - Always capture the original raw narration text from the statement in rawDescription.
7. Do NOT invent rows. Skip summary total rows, carried-forward balances, and header rows from the transaction list.`;

  const promptText = `Analyze this bank/financial statement${bankHint ? ` (Bank/Wallet hint: ${bankHint})` : ''} (${cleanName}) and return sorted entries for FinanceDesk.${
    extractedText ? `\n\nSTATEMENT CONTENT:\n${extractedText}` : ''
  }`;

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> =
    binaryPart ? [binaryPart, { text: promptText }] : [{ text: promptText }];

  const geminiPayload = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          bankDetected: { type: 'STRING' },
          statementFrom: { type: 'STRING' },
          statementTo: { type: 'STRING' },
          closingBalanceAmount: { type: 'NUMBER' },
          closingBalanceDate: { type: 'STRING' },
          summary: { type: 'STRING' },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                targetSection: { type: 'STRING' },
                date: { type: 'STRING' },
                activity: { type: 'STRING' },
                direction: { type: 'STRING' },
                category: { type: 'STRING' },
                balanceType: { type: 'STRING' },
                description: { type: 'STRING' },
                rawDescription: { type: 'STRING' },
                amount: { type: 'NUMBER' },
                holdingSymbol: { type: 'STRING' },
                holdingKind: { type: 'STRING' },
                holdingUnits: { type: 'NUMBER' },
                holdingCost: { type: 'NUMBER' },
                confidence: { type: 'STRING' },
                reason: { type: 'STRING' },
              },
              required: ['targetSection', 'date', 'direction', 'description', 'amount'],
            },
          },
        },
        required: ['bankDetected', 'summary', 'items'],
      },
    },
  };

  let rawJsonText = '';
  let lastError = 'AI statement parsing failed.';
  let lastStatus = 502;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const apiRes = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(geminiPayload),
          signal: AbortSignal.timeout(28000),
        }
      );

      if (!apiRes.ok) {
        const errBody = await apiRes.text();
        lastError = errBody.slice(0, 300) || `HTTP ${apiRes.status}`;
        if (apiRes.status === 403 || apiRes.status === 400) {
          lastStatus = 403;
          break;
        }
        if (apiRes.status === 429) {
          lastStatus = 429;
          break;
        }
        continue;
      }

      const data = (await apiRes.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
      };
      rawJsonText = (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      if (rawJsonText) {
        lastError = '';
        break;
      }
    } catch (err) {
      lastError = (err as Error).message || 'AI request timed out.';
    }
  }

  if (!rawJsonText) {
    if (lastStatus === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(lastError)) {
      return errorResponse(
        'Gemini API key error. Verify GEMINI_API_KEY in Cloudflare Pages Settings -> Environment variables.',
        403
      );
    }
    if (lastStatus === 429 || /RESOURCE_EXHAUSTED/i.test(lastError)) {
      return errorResponse('Gemini API quota temporarily reached. Please wait a moment and retry.', 429);
    }
    return errorResponse(`AI statement analysis failed: ${lastError}`, 502);
  }

  let parsed: {
    bankDetected?: string;
    statementFrom?: string;
    statementTo?: string;
    closingBalanceAmount?: number;
    closingBalanceDate?: string;
    summary?: string;
    items?: Array<Record<string, unknown>>;
  };
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return errorResponse('AI returned malformed statement JSON. Please retry.', 502);
  }

  const existingKeys = new Set(
    Array.isArray(body.existingTxKeys)
      ? body.existingTxKeys.filter((x): x is string => typeof x === 'string').slice(0, 5000)
      : []
  );

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items = rawItems
    .map((it, idx) => {
      const rawAmt = Math.abs(Number(it.amount) || 0);
      if (!Number.isFinite(rawAmt) || rawAmt <= 0) return null;

      const targetSection = VALID_TARGET_SECTIONS.has(String(it.targetSection))
        ? String(it.targetSection)
        : 'cashflow';
      const date = normalizeIsoDate(it.date);
      const direction = String(it.direction).toLowerCase() === 'income' ? 'income' : 'expense';
      const activityRaw = String(it.activity || '').toLowerCase();
      const activity = VALID_ACTIVITIES.has(activityRaw) ? activityRaw : 'operating';

      const catRaw = String(it.category || '').trim();
      const category = STATEMENT_CATEGORIES.has(catRaw)
        ? catRaw
        : direction === 'income'
          ? 'Other income'
          : 'Other';

      const balTypeRaw = String(it.balanceType || '').trim();
      const balanceType = VALID_BALANCE_TYPES.has(balTypeRaw) ? balTypeRaw : 'Other';
      const rawOriginalDesc = String(it.rawDescription || '').trim();
      const cleanedAiDesc = String(it.description || '')
        .replace(/\b(?:TXN|REF|FT|AUTH|TRACE)[:#\s-]*[A-Z0-9-]{4,}\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      const description = cleanedAiDesc || rawOriginalDesc || category;
      const originalDescription =
        rawOriginalDesc && rawOriginalDesc.toLowerCase() !== description.toLowerCase()
          ? rawOriginalDesc
          : undefined;

      const signedAmount =
        targetSection === 'cashflow' ? (direction === 'expense' ? -rawAmt : rawAmt) : rawAmt;

      const dupKey = `${date}|${Math.round(rawAmt)}`;
      const possibleDuplicate = targetSection === 'cashflow' && existingKeys.has(dupKey);

      const hKindRaw = String(it.holdingKind || '').trim();
      const holdingKind = VALID_HOLDING_KINDS.has(hKindRaw) ? hKindRaw : 'Stock';
      const confRaw = String(it.confidence || '').toLowerCase();
      const confidence =
        confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : 'medium';

      return {
        id: `stmt-${idx}-${randomHex(3)}`,
        include: !possibleDuplicate,
        targetSection,
        date,
        activity,
        direction,
        category,
        balanceType,
        description,
        originalDescription,
        amount: signedAmount,
        holdingSymbol: String(it.holdingSymbol || '').trim() || undefined,
        holdingKind: targetSection === 'holding' ? holdingKind : undefined,
        holdingUnits: targetSection === 'holding' ? Math.max(0, Number(it.holdingUnits) || 0) : undefined,
        holdingCost: targetSection === 'holding' ? Math.max(0, Number(it.holdingCost) || 0) : undefined,
        holdingSource: targetSection === 'holding' ? 'Yahoo' : undefined,
        confidence,
        reason: typeof it.reason === 'string' ? it.reason.trim() : undefined,
        possibleDuplicate,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const closingAmt = Number(parsed.closingBalanceAmount);
  const closingBalance =
    Number.isFinite(closingAmt) && closingAmt > 0
      ? {
          amount: closingAmt,
          date: normalizeIsoDate(parsed.closingBalanceDate || parsed.statementTo),
        }
      : null;

  return jsonResponse({
    bankDetected: (parsed.bankDetected || bankHint || 'Bank Statement').trim(),
    statementFrom: parsed.statementFrom ? normalizeIsoDate(parsed.statementFrom) : '',
    statementTo: parsed.statementTo ? normalizeIsoDate(parsed.statementTo) : '',
    closingBalance,
    summary: (parsed.summary || `Extracted ${items.length} entries from statement.`).trim(),
    items,
  });
}
