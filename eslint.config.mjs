import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'dist-server/**/*', 'public_html/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
