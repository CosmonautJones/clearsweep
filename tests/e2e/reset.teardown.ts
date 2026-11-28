import { expect, resetDemoData, test } from "./support/app";

// Runs after the whole e2e project (see playwright.config.ts): the shared demo is left on its seed.
test("leave the demo reset", async ({ browser, as }) => {
  await resetDemoData(browser);
  const owner = await as("owner");
  await owner.getByRole("link", { name: "Jobs", exact: true }).click();
  await expect(owner.getByRole("button", { name: /Looking for Crew/ }).filter({ hasText: /Dev Patel|Maria Chen|Priya Shah/ })).toHaveCount(3);
  await expect(owner.getByRole("button", { name: /^Sam Brooks / })).toHaveCount(0);
});
