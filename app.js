import {
  runGenerator,
  pauseGenerator,
  resetGenerator,
  exportGeneratorConfig,
  exportGeneratorDebug,
  exportGeneratorSummary,
} from "./generator-app.js";

const elements = {
  form: document.getElementById("config-form"),
  runButton: document.getElementById("run-button"),
  pauseButton: document.getElementById("pause-button"),
  resetButton: document.getElementById("reset-button"),
  exportButton: document.getElementById("export-button"),
  exportSummaryButton: document.getElementById("export-summary-button"),
  exportDebugButton: document.getElementById("export-debug-button"),
  statusValue: document.getElementById("status-value"),
  scoreValue: document.getElementById("score-value"),
  timeValue: document.getElementById("time-value"),
  logOutput: document.getElementById("log-output"),
  preview: document.getElementById("reactor-preview"),
  componentsTableBody: document.getElementById("components-table-body"),
  iterationDebug: document.getElementById("iteration-debug"),
  runHistory: document.getElementById("run-history"),
};

function getNumberValue(id) {
  return Number(document.getElementById(id).value);
}

function getOptionalNumberValue(id) {
  const value = document.getElementById(id).value.trim();
  return value === "" ? 0 : Number(value);
}

function getCheckboxValue(id) {
  return document.getElementById(id).checked;
}

function getSelectedGoal() {
  return document.querySelector('input[name="goal"]:checked')?.value ?? "output";
}

export function getDimensions() {
  return {
    width: getNumberValue("width"),
    height: getNumberValue("height"),
    depth: getNumberValue("depth"),
  };
}

export function getFuelData() {
  return {
    energy: getNumberValue("energy"),
    heat: getNumberValue("heat"),
    depletion: getNumberValue("depletion"),
    irradiation: getNumberValue("irradiation"),
  };
}

export function getConstraints() {
  return {
    symmetryX: getCheckboxValue("symmetry-x"),
    symmetryY: getCheckboxValue("symmetry-y"),
    symmetryZ: getCheckboxValue("symmetry-z"),
  };
}

export function getGoal() {
  return getSelectedGoal();
}

export function getConfig() {
  return {
    dimensions: getDimensions(),
    fuel: getFuelData(),
    constraints: getConstraints(),
    goal: getGoal(),
    targetIrradiationLines: getOptionalNumberValue("target-irradiation-lines"),
  };
}

export function getElements() {
  return elements;
}

export function log(message) {
  const timestamp = new Date().toLocaleTimeString();
  elements.logOutput.textContent += `\n[${timestamp}] ${message}`;
  elements.logOutput.scrollTop = elements.logOutput.scrollHeight;
}

export function setStatus(status) {
  elements.statusValue.textContent = status;
}

export function setScore(score) {
  elements.scoreValue.textContent = String(score);
}

export function setTime(time) {
  elements.timeValue.textContent = String(time);
}

export function setPreviewHtml(html) {
  elements.preview.innerHTML = html;
}

export function resetPreview() {
  elements.preview.innerHTML = "<p>Preview area. You can inject a grid, a canvas, or an HTML render here.</p>";
}

export function setComponentsTableRows(html) {
  elements.componentsTableBody.innerHTML = html;
}

export function setIterationDebugHtml(html) {
  elements.iterationDebug.innerHTML = html;
}

export function setRunHistoryHtml(html) {
  elements.runHistory.innerHTML = html;
}

export function resetOutput() {
  setStatus("Idle");
  setScore("-");
  setTime("-");
  resetPreview();
  setIterationDebugHtml("<p>No iteration yet.</p>");
  setRunHistoryHtml("<p>No completed run yet.</p>");
  elements.logOutput.textContent = "[reset] Interface reset.";
}

function wireEvents() {
  elements.runButton.addEventListener("click", runSafely(runGenerator));
  elements.pauseButton.addEventListener("click", runSafely(pauseGenerator));
  elements.resetButton.addEventListener("click", runSafely(resetGenerator));
  elements.exportButton.addEventListener("click", runSafely(exportGeneratorConfig));
  elements.exportSummaryButton.addEventListener("click", runSafely(exportGeneratorSummary));
  elements.exportDebugButton.addEventListener("click", runSafely(exportGeneratorDebug));
}

function runSafely(action) {
  return () => {
    try {
      const result = action();

      if (result?.catch) {
        result.catch(reportError);
      }
    } catch (error) {
      reportError(error);
    }
  };
}

function reportError(error) {
  const message = error instanceof Error ? error.message : String(error);
  setStatus("Error");
  log(`ERROR: ${message}`);
  console.error(error);
}

function initApp() {
  wireEvents();
  log("app.js loaded.");
  console.info("Nuclearcraft generator app loaded.");
}

initApp();
