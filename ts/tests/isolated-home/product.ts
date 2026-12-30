export const productTest = {
  globalSetup: ["../../tests/isolated-home/global-setup.ts"],
  setupFiles: ["../../tests/isolated-home/setup.ts"],
  env: { PE_LANE: "dev" },
  testTimeout: 15_000,
  expect: { poll: { timeout: 10_000 } },
};
