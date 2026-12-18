// Set by automated desktop checks before loading the application.
export const hiddenCheckWindows = process.env.TASKBOARD_CHECK_WINDOW_MODE === "hidden";

export const checkWindowOptions = hiddenCheckWindows
  ? { show: false, focusable: false, skipTaskbar: true }
  : {};

export const checkWebPreferences = hiddenCheckWindows
  ? { backgroundThrottling: false, offscreen: true }
  : {};
