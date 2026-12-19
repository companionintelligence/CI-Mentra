/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  testEnvironment: 'node',
  transform: {
    // Jest/ts-jest run under Node's CommonJS module loader, independent of
    // the app's own "type": "module" / NodeNext ESM setup used for the
    // Deno/tsc build. tsconfig.jest.json overrides "module" back to
    // CommonJS so ts-jest emits require()-based output Jest can execute.
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.jest.json' }],
    // @noble/post-quantum and its @noble dependencies ship ES modules only, so
    // they are compiled to CommonJS too. Deno and Node load them as they are.
    '^.+[\\\\/]node_modules[\\\\/]@noble[\\\\/].+\\.js$': [
      'ts-jest',
      { tsconfig: { allowJs: true, module: 'CommonJS', target: 'ES2022', isolatedModules: true } },
    ],
  },
  transformIgnorePatterns: ['/node_modules/(?!@noble/)'],
  testMatch: [
    '**/__tests__/**/*.ts',
    '**/*.test.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/__tests__/**',
    '!src/index.ts',
  ],
};
