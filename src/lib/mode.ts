export type AppMode = "demo" | "live";
export const APP_MODE: AppMode = process.env.NEXT_PUBLIC_APP_MODE === "live" ? "live" : "demo";
export const IS_LIVE = APP_MODE === "live";
export const IS_DEMO = !IS_LIVE;
