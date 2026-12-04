import { test } from "@playwright/test";

test("owner login message", async ({ page }) => {
  const email = process.env.LIVE_OWNER_EMAIL || "";
  const password = process.env.LIVE_OWNER_PASSWORD || "";
  console.log("owner email set:", email.length > 0, "looks like an email:", /^\S+@\S+\.\S+$/.test(email), "password length ok:", password.length >= 10);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page.waitForTimeout(8000);
  console.log("URL path:", new URL(page.url()).pathname);
  const alerts = await page.getByRole("alert").allInnerTexts();
  console.log("MESSAGES:", alerts.join(" | ") || (await page.locator("form").innerText()).replace(/\s+/g, " ").slice(0, 300));
});
