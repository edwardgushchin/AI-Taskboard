import { parentPort, workerData } from "node:worker_threads";
import { GoalHistoryIndex, hasGoalHistory, latestGoalWorkTurn, readManagerHistory, readManagerLocalPage } from "./manager-history.ts";

const port = parentPort!;
const index = workerData === "work" ? new GoalHistoryIndex() : undefined;
port.on("message", ({ id, project, cursor, hasProvider, availabilityOnly, latestWork, background }) => {
  try {
    let result;
    if (background) {
      result = readManagerHistory(project, cursor, "background");
    } else if (latestWork) {
      result = latestGoalWorkTurn(project);
    } else if (!index) {
      result = readManagerLocalPage(project, cursor, "chat", hasProvider);
    } else if (availabilityOnly) {
      result = { goalLogAvailable: hasGoalHistory(project) };
    } else {
      result = index.read(project, cursor, hasProvider);
    }
    port.postMessage({ id, result });
  } catch (error) {
    port.postMessage({ id, error: (error as Error).message });
  }
});
