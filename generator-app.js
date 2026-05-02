import {
  getConfig,
  getElements,
  log,
  resetOutput,
  setComponentsTableRows,
  setPreviewHtml,
  setIterationDebugHtml,
  setRunHistoryHtml,
  setScore,
  setStatus,
  setTime,
} from "./app.js";
import { COMPONENTS, COMPONENT_BY_ID } from "./reactor-data.js";

const DIRECT_FUEL_LINK_ENERGY_BONUS = 1;
const MODERATED_FUEL_LINK_ENERGY_BONUS = 1;
const PROGRESS_UPDATE_INTERVAL_MS = 200;
const LAYER_PREVIEW_UPDATE_INTERVAL_MS = 2_000;
let activeRunId = 0;
let lastResult = null;

const DIRECTIONS = [
  { axis: "x", delta: { x: 1, y: 0, z: 0 } },
  { axis: "x", delta: { x: -1, y: 0, z: 0 } },
  { axis: "y", delta: { x: 0, y: 1, z: 0 } },
  { axis: "y", delta: { x: 0, y: -1, z: 0 } },
  { axis: "z", delta: { x: 0, y: 0, z: 1 } },
  { axis: "z", delta: { x: 0, y: 0, z: -1 } },
];

const OPPOSITE_PAIRS = [
  [
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
  ],
  [
    { x: 0, y: 1, z: 0 },
    { x: 0, y: -1, z: 0 },
  ],
  [
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
  ],
];

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value, decimals = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return String(value);
  }

  return value.toFixed(decimals);
}

function getDisplayMetric(evaluation, goal) {
  if (!evaluation) {
    return "-";
  }

  if (goal === "irradiation") {
    return `${evaluation.stats.irradiationLines} line(s), ${formatNumber(evaluation.stats.irradiation)} irradiation`;
  }

  if (goal === "fuel") {
    return `${evaluation.fuelCells} fuel cell(s)`;
  }

  return `${formatNumber(evaluation.stats.totalEnergy)} FE/t`;
}

function getCellCount(dimensions) {
  return dimensions.width * dimensions.height * dimensions.depth;
}

function canRuleTargetExist(targetId, goal) {
  if (targetId === "casing") {
    return true;
  }

  if (targetId === "irradiator" && goal !== "irradiation") {
    return false;
  }

  return Boolean(COMPONENT_BY_ID[targetId]);
}

function isRuleSatisfiable(rule, goal) {
  if (!rule || rule.kind === "none") {
    return true;
  }

  if (rule.kind === "min" || rule.kind === "exact" || rule.kind === "between") {
    return canRuleTargetExist(rule.target, goal);
  }

  if (rule.kind === "all") {
    return rule.rules.every((childRule) => isRuleSatisfiable(childRule, goal));
  }

  if (rule.kind === "any") {
    return rule.rules.some((childRule) => isRuleSatisfiable(childRule, goal));
  }

  return false;
}

function keyOf(position) {
  return `${position.x},${position.y},${position.z}`;
}

function inBounds(position, dimensions) {
  return (
    position.x >= 0 &&
    position.x < dimensions.width &&
    position.y >= 0 &&
    position.y < dimensions.height &&
    position.z >= 0 &&
    position.z < dimensions.depth
  );
}

function addPosition(position, delta) {
  return {
    x: position.x + delta.x,
    y: position.y + delta.y,
    z: position.z + delta.z,
  };
}

function createGrid(dimensions, picker) {
  const cells = [];

  for (let y = 0; y < dimensions.height; y += 1) {
    for (let z = 0; z < dimensions.depth; z += 1) {
      for (let x = 0; x < dimensions.width; x += 1) {
        const position = { x, y, z };
        cells.push({
          ...position,
          id: picker(position, dimensions),
        });
      }
    }
  }

  return cells;
}

function getCell(grid, dimensions, position) {
  if (!inBounds(position, dimensions)) {
    return { id: "casing", virtual: true };
  }

  const index = position.y * dimensions.depth * dimensions.width + position.z * dimensions.width + position.x;
  return grid[index];
}

function isMatchingNeighbor(cell, targetId, activeHeatSinks, activeNonHeatCells = null) {
  if (!cell || cell.id !== targetId) {
    return false;
  }

  const component = COMPONENT_BY_ID[cell.id];
  if (component?.type === "casing" || component?.type === "fuel_cell") {
    return true;
  }

  if (component?.type === "moderator" || component?.type === "irradiator") {
    return activeNonHeatCells ? activeNonHeatCells.has(keyOf(cell)) : true;
  }

  if (component?.type !== "heat_sink") {
    return false;
  }

  return activeHeatSinks.has(keyOf(cell));
}

function countNeighbors(grid, dimensions, position, targetId, activeHeatSinks, activeNonHeatCells = null) {
  return DIRECTIONS.reduce((count, direction) => {
    const neighbor = getCell(grid, dimensions, addPosition(position, direction.delta));
    return count + (isMatchingNeighbor(neighbor, targetId, activeHeatSinks, activeNonHeatCells) ? 1 : 0);
  }, 0);
}

function hasOppositePair(grid, dimensions, position, targetId, activeHeatSinks, activeNonHeatCells = null) {
  return OPPOSITE_PAIRS.some(([first, second]) => {
    const firstNeighbor = getCell(grid, dimensions, addPosition(position, first));
    const secondNeighbor = getCell(grid, dimensions, addPosition(position, second));

    return (
      isMatchingNeighbor(firstNeighbor, targetId, activeHeatSinks, activeNonHeatCells) &&
      isMatchingNeighbor(secondNeighbor, targetId, activeHeatSinks, activeNonHeatCells)
    );
  });
}

function matchesRule(grid, dimensions, cell, rule, activeHeatSinks, activeNonHeatCells = null) {
  if (!rule || rule.kind === "none") {
    return true;
  }

  if (rule.kind === "all") {
    return rule.rules.every((childRule) => matchesRule(
      grid,
      dimensions,
      cell,
      childRule,
      activeHeatSinks,
      activeNonHeatCells,
    ));
  }

  if (rule.kind === "any") {
    return rule.rules.some((childRule) => matchesRule(
      grid,
      dimensions,
      cell,
      childRule,
      activeHeatSinks,
      activeNonHeatCells,
    ));
  }

  if (rule.kind === "min") {
    return countNeighbors(grid, dimensions, cell, rule.target, activeHeatSinks, activeNonHeatCells) >= rule.count;
  }

  if (rule.kind === "exact") {
    return countNeighbors(grid, dimensions, cell, rule.target, activeHeatSinks, activeNonHeatCells) === rule.count;
  }

  if (rule.kind === "between") {
    return hasOppositePair(grid, dimensions, cell, rule.target, activeHeatSinks, activeNonHeatCells);
  }

  return false;
}

function solveActiveHeatSinks(grid, dimensions) {
  const heatSinks = grid.filter((cell) => COMPONENT_BY_ID[cell.id]?.type === "heat_sink");
  const activeNonHeatCells = getActiveNonHeatCells(grid, dimensions);
  let activeHeatSinks = new Set(heatSinks.map(keyOf));
  let changed = true;
  let cycleDetected = false;
  let converged = false;
  let iterations = 0;
  const seenStates = new Set();

  while (changed) {
    changed = false;
    iterations += 1;

    const nextActive = new Set();

    for (const cell of heatSinks) {
      const component = COMPONENT_BY_ID[cell.id];
      if (matchesRule(grid, dimensions, cell, component.rule, activeHeatSinks, activeNonHeatCells)) {
        nextActive.add(keyOf(cell));
      }
    }

    if (nextActive.size !== activeHeatSinks.size) {
      changed = true;
    } else {
      for (const key of nextActive) {
        if (!activeHeatSinks.has(key)) {
          changed = true;
          break;
        }
      }
    }

    activeHeatSinks = nextActive;

    const signature = [...activeHeatSinks].sort().join("|");
    if (seenStates.has(signature)) {
      cycleDetected = changed;
      break;
    }

    seenStates.add(signature);
  }

  converged = !changed;

  return { activeHeatSinks, cycleDetected, converged, iterations };
}

function isModeratorActive(grid, dimensions, cell) {
  return matchesRule(grid, dimensions, cell, COMPONENT_BY_ID.moderator.rule, new Set());
}

function getActiveNonHeatCells(grid, dimensions) {
  const activeCells = new Set();

  for (const cell of grid) {
    const component = COMPONENT_BY_ID[cell.id];

    if (component?.type === "fuel_cell") {
      activeCells.add(keyOf(cell));
    }

    if (component?.type === "moderator" && isModeratorActive(grid, dimensions, cell)) {
      activeCells.add(keyOf(cell));
    }

    if (component?.type === "irradiator" && countIrradiatorLines(grid, dimensions, cell) > 0) {
      activeCells.add(keyOf(cell));
    }
  }

  return activeCells;
}

function isIrradiatorActive(grid, dimensions, cell) {
  return countIrradiatorLines(grid, dimensions, cell) > 0;
}

function countIrradiatorLines(grid, dimensions, cell) {
  return DIRECTIONS.reduce((lines, direction) => {
    const moderator = getCell(grid, dimensions, addPosition(cell, direction.delta));
    const fuelCell = getCell(grid, dimensions, addPosition(cell, {
      x: direction.delta.x * 2,
      y: direction.delta.y * 2,
      z: direction.delta.z * 2,
    }));

    return lines + (moderator?.id === "moderator" && fuelCell?.id === "fuel_cell" ? 1 : 0);
  }, 0);
}

function getFunctionalModeratorKeys(grid, dimensions) {
  const moderators = new Set();

  for (const cell of grid) {
    if (cell.id === "moderator" && countNeighbors(grid, dimensions, cell, "fuel_cell", new Set()) > 0) {
      moderators.add(keyOf(cell));
    }
  }

  for (const cell of grid) {
    if (cell.id !== "fuel_cell") {
      continue;
    }

    for (const direction of DIRECTIONS) {
      const lineModerators = [];

      for (let distance = 1; distance <= 5; distance += 1) {
        const neighbor = getCell(grid, dimensions, addPosition(cell, {
          x: direction.delta.x * distance,
          y: direction.delta.y * distance,
          z: direction.delta.z * distance,
        }));

        if (neighbor?.id === "fuel_cell") {
          for (const moderator of lineModerators) {
            moderators.add(keyOf(moderator));
          }

          break;
        }

        if (distance <= 4 && neighbor?.id === "moderator") {
          lineModerators.push(neighbor);
          continue;
        }

        break;
      }
    }
  }

  return moderators;
}

function countFuelCellLinks(grid, dimensions, cell) {
  return DIRECTIONS.reduce((result, direction) => {
    let moderatorsInLine = 0;

    for (let distance = 1; distance <= 5; distance += 1) {
      const neighbor = getCell(grid, dimensions, addPosition(cell, {
        x: direction.delta.x * distance,
        y: direction.delta.y * distance,
        z: direction.delta.z * distance,
      }));

      if (neighbor?.id === "fuel_cell") {
        return {
          directLinks: result.directLinks + (moderatorsInLine === 0 ? 1 : 0),
          linkedCells: result.linkedCells + 1,
          linkModerators: result.linkModerators + moderatorsInLine,
          moderatedLinks: result.moderatedLinks + (moderatorsInLine > 0 ? 1 : 0),
        };
      }

      if (distance <= 4 && neighbor?.id === "moderator") {
        moderatorsInLine += 1;
        continue;
      }

      break;
    }

    return result;
  }, { directLinks: 0, linkedCells: 0, linkModerators: 0, moderatedLinks: 0 });
}

function calculateReactorStats(grid, dimensions, fuel, evaluation) {
  let totalEnergy = 0;
  let fuelHeat = 0;
  let irradiationLines = 0;
  const fuelCellBreakdown = [];

  for (const cell of grid) {
    const component = COMPONENT_BY_ID[cell.id];

    if (component?.type === "fuel_cell") {
      const {
        directLinks,
        linkedCells,
        linkModerators,
        moderatedLinks,
      } = countFuelCellLinks(grid, dimensions, cell);
      const adjacentModerators = countNeighbors(grid, dimensions, cell, "moderator", new Set(), evaluation.activeCells);
      const moderatorBonusCount = adjacentModerators + linkModerators;
      const energyMultiplier =
        1 +
        directLinks * DIRECT_FUEL_LINK_ENERGY_BONUS +
        moderatedLinks * MODERATED_FUEL_LINK_ENERGY_BONUS +
        moderatorBonusCount / 6;
      const heatMultiplier = ((linkedCells + 1) * (linkedCells + 2)) / 2 + moderatorBonusCount / 3;
      const energy = fuel.energy * energyMultiplier;
      const heat = fuel.heat * heatMultiplier;

      totalEnergy += energy;
      fuelHeat += heat;
      fuelCellBreakdown.push({
        adjacentModerators,
        directLinks,
        energy,
        energyMultiplier,
        heat,
        heatMultiplier,
        linkModerators,
        linkedCells,
        moderatorBonusCount,
        moderatedLinks,
        position: { x: cell.x, y: cell.y, z: cell.z },
      });
    }

    if (component?.type === "irradiator" && evaluation.activeCells.has(keyOf(cell))) {
      irradiationLines += countIrradiatorLines(grid, dimensions, cell);
    }
  }

  const irradiationHeat = irradiationLines * 30;
  const generatedHeat = fuelHeat + irradiationHeat;
  const netCooling = evaluation.activeCooling - generatedHeat;

  return {
    depletionTime: evaluation.fuelCells > 0 ? fuel.depletion / evaluation.fuelCells : 0,
    fuelCellBreakdown,
    fuelHeat,
    generatedHeat,
    irradiation: irradiationLines * fuel.irradiation,
    irradiationHeat,
    irradiationLines,
    isStable: netCooling >= 0,
    netCooling,
    totalEnergy,
  };
}

function evaluateGrid(grid, dimensions, fuel) {
  const { activeHeatSinks, cycleDetected, converged, iterations } = solveActiveHeatSinks(grid, dimensions);
  const functionalModerators = getFunctionalModeratorKeys(grid, dimensions);
  const activeCells = new Set();
  let activeCooling = 0;
  let fuelCells = 0;
  let heatSinks = 0;
  let inactiveCoolingPotential = 0;
  let activeModerators = 0;
  let activeIrradiators = 0;
  let irradiators = 0;

  for (const cell of grid) {
    const component = COMPONENT_BY_ID[cell.id];

    if (component?.type === "fuel_cell") {
      fuelCells += 1;
      activeCells.add(keyOf(cell));
    }

    if (component?.type === "moderator" && functionalModerators.has(keyOf(cell))) {
      activeModerators += 1;
      activeCells.add(keyOf(cell));
    }

    if (component?.type === "irradiator") {
      irradiators += 1;

      if (isIrradiatorActive(grid, dimensions, cell)) {
        activeIrradiators += 1;
        activeCells.add(keyOf(cell));
      }
    }

    if (component?.type === "heat_sink" && activeHeatSinks.has(keyOf(cell))) {
      heatSinks += 1;
      activeCooling += component.cooling ?? 0;
      activeCells.add(keyOf(cell));
    } else if (component?.type === "heat_sink") {
      heatSinks += 1;
      inactiveCoolingPotential += component.cooling ?? 0;
    }
  }

  const evaluation = {
    activeCells,
    activeCooling,
    activeHeatSinks,
    activeIrradiators,
    activeModerators,
    cycleDetected,
    fuelCells,
    heatSinks,
    inactiveCoolingPotential,
    inactiveHeatSinks: heatSinks - activeHeatSinks.size,
    isValid: fuelCells > 0,
    irradiators,
    inactiveIrradiators: irradiators - activeIrradiators,
    converged,
    iterations,
  };

  evaluation.stats = calculateReactorStats(grid, dimensions, fuel, evaluation);

  return evaluation;
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function randomCellIndex(grid) {
  return Math.floor(Math.random() * grid.length);
}

function getSymmetricPositions(position, dimensions, constraints) {
  const xValues = constraints.symmetryX ? [position.x, dimensions.width - 1 - position.x] : [position.x];
  const yValues = constraints.symmetryY ? [position.y, dimensions.height - 1 - position.y] : [position.y];
  const zValues = constraints.symmetryZ ? [position.z, dimensions.depth - 1 - position.z] : [position.z];
  const positionsByKey = new Map();

  for (const x of xValues) {
    for (const y of yValues) {
      for (const z of zValues) {
        positionsByKey.set(keyOf({ x, y, z }), { x, y, z });
      }
    }
  }

  return [...positionsByKey.values()];
}

function setSymmetricCell(grid, dimensions, position, id, constraints) {
  for (const symmetricPosition of getSymmetricPositions(position, dimensions, constraints)) {
    getCell(grid, dimensions, symmetricPosition).id = id;
  }
}

function cloneGrid(grid) {
  return grid.map((cell) => ({ ...cell }));
}

function forceFuelCell(grid, dimensions, constraints) {
  if (grid.some((cell) => cell.id === "fuel_cell")) {
    return;
  }

  setSymmetricCell(grid, dimensions, grid[randomCellIndex(grid)], "fuel_cell", constraints);
}

function canPlaceLine(position, direction, dimensions) {
  return (
    inBounds(position, dimensions) &&
    inBounds(addPosition(position, direction), dimensions) &&
    inBounds(addPosition(position, {
      x: direction.x * 2,
      y: direction.y * 2,
      z: direction.z * 2,
    }), dimensions)
  );
}

function canPlaceSymmetricLine(start, direction, dimensions, constraints) {
  if (!canPlaceLine(start, direction, dimensions)) {
    return false;
  }

  const moderatorPosition = addPosition(start, direction);
  const irradiatorPosition = addPosition(start, {
    x: direction.x * 2,
    y: direction.y * 2,
    z: direction.z * 2,
  });
  const roleByPosition = new Map();
  const roles = [
    { id: "fuel_cell", position: start },
    { id: "moderator", position: moderatorPosition },
    { id: "irradiator", position: irradiatorPosition },
  ];

  for (const role of roles) {
    for (const symmetricPosition of getSymmetricPositions(role.position, dimensions, constraints)) {
      const key = keyOf(symmetricPosition);
      const existingRole = roleByPosition.get(key);

      if (existingRole && existingRole !== role.id) {
        return false;
      }

      roleByPosition.set(key, role.id);
    }
  }

  return true;
}

function placeIrradiatorLine(grid, dimensions, constraints) {
  const directions = DIRECTIONS.map((direction) => direction.delta);

  for (let attempt = 0; attempt < 120; attempt += 1) {
    const start = grid[randomCellIndex(grid)];
    const direction = randomItem(directions);

    if (!canPlaceSymmetricLine(start, direction, dimensions, constraints)) {
      continue;
    }

    const moderatorPosition = addPosition(start, direction);
    const irradiatorPosition = addPosition(start, {
      x: direction.x * 2,
      y: direction.y * 2,
      z: direction.z * 2,
    });

    setSymmetricCell(grid, dimensions, start, "fuel_cell", constraints);
    setSymmetricCell(grid, dimensions, moderatorPosition, "moderator", constraints);
    setSymmetricCell(grid, dimensions, irradiatorPosition, "irradiator", constraints);
    return true;
  }

  return false;
}

function isStrictlyValidCandidate(evaluation, goal) {
  return (
    evaluation.stats.isStable &&
    evaluation.inactiveHeatSinks === 0 &&
    (goal !== "irradiation" || (
      evaluation.inactiveIrradiators === 0 &&
      evaluation.stats.irradiationLines > 0
    ))
  );
}

function waitForRender() {
  return new Promise((resolve) => {
    requestAnimationFrame(resolve);
  });
}

function buildProgressHtml(progress, previewGrid = null, dimensions = null, previewEvaluation = null) {
  const percent = Math.min(100, Math.floor((progress.totalIterations / progress.totalPlannedIterations) * 100));
  const elapsedSeconds = (progress.elapsedMs / 1000).toFixed(1);
  const best = progress.bestEvaluation;
  const bestStability = best?.stats
    ? `${best.stats.isStable ? "stable" : "unstable"}, net ${formatNumber(best.stats.netCooling)} H/t`
    : "-";
  const previewHtml = previewGrid && dimensions && previewEvaluation
    ? `
      <div class="live-preview">
        <h4>Best layout preview</h4>
        <div class="reactor-layers reactor-layers--live">
          ${buildLayerHtml(previewGrid, dimensions, previewEvaluation)}
        </div>
      </div>
    `
    : "";

  return `
    <div class="reactor-progress">
      <h4>Search running</h4>
      <div class="progress-bar" aria-label="Search progress">
        <span style="width: ${percent}%"></span>
      </div>
      <p>
        <strong>Phase:</strong> <span class="metric-value">${escapeHtml(progress.phase)}</span>
        <strong>Iteration:</strong> <span class="metric-value metric-value--wide">${progress.totalIterations}/${progress.totalPlannedIterations}</span>
        <strong>Time:</strong> <span class="metric-value">${elapsedSeconds}s</span>
      </p>
      <p>
        <strong>Current:</strong> <span class="metric-value metric-value--wide">${escapeHtml(progress.currentMetric)}</span>
        <strong>Best:</strong> <span class="metric-value metric-value--wide">${escapeHtml(progress.bestMetric)}</span>
        <strong>Best status:</strong> <span class="metric-value metric-value--wide">${escapeHtml(bestStability)}</span>
      </p>
    </div>
    ${previewHtml}
  `;
}

function buildResultHtml(grid, dimensions, evaluation, searchStats) {
  const cellCount = getCellCount(dimensions);
  const airCount = countAirCells(grid);
  const filledCount = cellCount - airCount;
  const heatText = evaluation.stats.irradiationHeat > 0
    ? `${evaluation.stats.generatedHeat.toFixed(2)} H/t (${evaluation.stats.fuelHeat.toFixed(2)} fuel + ${evaluation.stats.irradiationHeat.toFixed(2)} irradiation)`
    : `${evaluation.stats.generatedHeat.toFixed(2)} H/t`;
  const strictValid = isStrictlyValidCandidate(evaluation, searchStats.goal ?? "output");

  return `
    <div class="reactor-summary">
      <p>
        <strong>Goal result:</strong> ${escapeHtml(searchStats.bestMetric)}
        <strong>Status:</strong> ${strictValid ? "valid" : "fallback"}
        <strong>Iterations:</strong> ${searchStats.totalIterations}
      </p>
      <p>
        <strong>FE/t:</strong> ${evaluation.stats.totalEnergy.toFixed(2)}
        <strong>Irradiation lines:</strong> ${evaluation.stats.irradiationLines}
        <strong>Irradiation:</strong> ${evaluation.stats.irradiation.toFixed(2)}
        <strong>Depletion:</strong> ${evaluation.stats.depletionTime.toFixed(2)}s
      </p>
      <p>
        <strong>Stable:</strong> ${evaluation.stats.isStable ? "yes" : "no"}
        <strong>Heat:</strong> ${heatText}
        <strong>Cooling:</strong> ${evaluation.activeCooling.toFixed(2)} H/t
        <strong>Net:</strong> ${evaluation.stats.netCooling.toFixed(2)} H/t
      </p>
      <p>
        <strong>Fuel cells:</strong> ${evaluation.fuelCells}
        <strong>Moderators:</strong> ${evaluation.activeModerators}
        <strong>Heat sinks:</strong> ${evaluation.activeHeatSinks.size}/${evaluation.heatSinks} active
        <strong>Irradiators:</strong> ${evaluation.activeIrradiators}/${evaluation.irradiators} active
        <strong>Filled:</strong> ${filledCount}/${cellCount}
        <strong>Air:</strong> ${airCount}
      </p>
    </div>
    <div class="reactor-layers">${buildLayerHtml(grid, dimensions, evaluation)}</div>
  `;
}

function buildLayerHtml(grid, dimensions, evaluation) {
  const layers = [];

  for (let y = 0; y < dimensions.height; y += 1) {
    const rows = [];

    for (let z = 0; z < dimensions.depth; z += 1) {
      const cells = [];

      for (let x = 0; x < dimensions.width; x += 1) {
        const cell = getCell(grid, dimensions, { x, y, z });
        const component = COMPONENT_BY_ID[cell.id];
        const isActive = evaluation.activeCells.has(keyOf(cell));
        const title = `${component.name} (${x}, ${y}, ${z})${isActive ? " active" : " inactive"}`;

        cells.push(`
          <span class="reactor-symbol ${isActive ? "is-active" : "is-inactive"}" title="${escapeHtml(title)}">${escapeHtml(component.symbol)}</span>
        `);
      }

      rows.push(`<div class="reactor-row">${cells.join(" ")}</div>`);
    }

    layers.push(`
      <section class="reactor-layer">
        <h4>Layer Y=${y}</h4>
        <div class="reactor-grid">
          ${rows.join("")}
        </div>
      </section>
    `);
  }

  return layers.join("");
}

function buildComponentsTableHtml(grid, evaluation) {
  const counts = new Map();

  for (const cell of grid) {
    const current = counts.get(cell.id) ?? { total: 0, active: 0 };
    current.total += 1;
    current.active += evaluation.activeCells.has(keyOf(cell)) ? 1 : 0;
    counts.set(cell.id, current);
  }

  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, count]) => {
      const component = COMPONENT_BY_ID[id];
      const value = component.type === "heat_sink" ? `${component.cooling ?? 0} H/t` : "-";
      const activeText = component.type === "air" ? `0/${count.total}` : `${count.active}/${count.total}`;

      return `
        <tr>
          <td>${escapeHtml(component.type)}</td>
          <td>${escapeHtml(component.symbol)} - ${escapeHtml(component.name)}</td>
          <td>${escapeHtml(value)}</td>
          <td>${activeText}</td>
        </tr>
      `;
    })
    .join("");
}

function buildHistoryHtml(history, goal) {
  if (history.length === 0) {
    return "<p>No completed run yet.</p>";
  }

  return `
    <table>
      <thead>
        <tr>
          <th>#</th>
          <th>Result</th>
          <th>Stable</th>
          <th>Heat sinks</th>
          <th>Irradiators</th>
          <th>Air</th>
          <th>Net cooling</th>
          <th>Time</th>
        </tr>
      </thead>
      <tbody>
        ${history.map((entry) => `
          <tr>
            <td>${entry.session}</td>
            <td>${escapeHtml(getDisplayMetric(entry.evaluation, goal))}</td>
            <td>${entry.evaluation.stats.isStable ? "yes" : "no"}</td>
            <td>${entry.evaluation.activeHeatSinks.size}/${entry.evaluation.heatSinks}</td>
            <td>${entry.evaluation.activeIrradiators}/${entry.evaluation.irradiators}</td>
            <td>${entry.airCount}</td>
            <td>${entry.evaluation.stats.netCooling.toFixed(2)} H/t</td>
            <td>${(entry.elapsedMs / 1000).toFixed(1)}s</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

function buildIterationDebugHtml(iterations) {
  if (iterations.length === 0) {
    return "<p>No iteration yet.</p>";
  }

  return `
    <table class="iteration-debug-table">
      <thead>
        <tr>
          <th>Iter</th>
          <th>Phase</th>
          <th>Accepted</th>
          <th>Lines</th>
          <th>Irradiators</th>
          <th>Cooling</th>
          <th>Heat</th>
          <th>Net</th>
          <th>Stable</th>
          <th>Heat sinks</th>
          <th>Air</th>
        </tr>
      </thead>
      <tbody>
        ${iterations.map((entry) => `
          <tr>
            <td>${entry.session}.${entry.iteration}</td>
            <td>${escapeHtml(entry.phase)}</td>
            <td>${entry.accepted ? "yes" : "no"}</td>
            <td>${entry.evaluation.stats.irradiationLines}</td>
            <td>${entry.evaluation.activeIrradiators}/${entry.evaluation.irradiators}</td>
            <td>${entry.evaluation.activeCooling.toFixed(0)}</td>
            <td>${entry.evaluation.stats.generatedHeat.toFixed(0)}</td>
            <td>${entry.evaluation.stats.netCooling.toFixed(0)}</td>
            <td>${entry.evaluation.stats.isStable ? "yes" : "no"}</td>
            <td>${entry.evaluation.activeHeatSinks.size}/${entry.evaluation.heatSinks}</td>
            <td>${entry.airCount}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

function formatLayersText(grid, dimensions) {
  const lines = [];

  for (let y = 0; y < dimensions.height; y += 1) {
    lines.push(`Y=${y}`);

    for (let z = 0; z < dimensions.depth; z += 1) {
      const row = [];

      for (let x = 0; x < dimensions.width; x += 1) {
        const cell = getCell(grid, dimensions, { x, y, z });
        row.push(COMPONENT_BY_ID[cell.id].symbol);
      }

      lines.push(row.join(" "));
    }

    if (y < dimensions.height - 1) {
      lines.push("");
    }
  }

  return lines.join("\n");
}

function formatSummaryText(result) {
  const { config, evaluation, grid } = result;
  const { dimensions } = config;
  const cellCount = getCellCount(dimensions);
  const airCount = countAirCells(grid);
  const filledCount = cellCount - airCount;

  return [
    `Dims: ${dimensions.width}x${dimensions.height}x${dimensions.depth}`,
    `Goal: ${config.goal}`,
    "",
    formatLayersText(grid, dimensions),
    "",
    "Calculated:",
    `FE/t: ${evaluation.stats.totalEnergy.toFixed(2)}`,
    `Irradiation lines: ${evaluation.stats.irradiationLines}`,
    `Irradiation: ${evaluation.stats.irradiation.toFixed(2)}`,
    `Heat: ${evaluation.stats.generatedHeat.toFixed(2)} H/t`,
    `Cooling: ${evaluation.activeCooling.toFixed(2)} H/t`,
    `Net cooling: ${evaluation.stats.netCooling.toFixed(2)} H/t`,
    `Stable: ${evaluation.stats.isStable ? "yes" : "no"}`,
    `Fuel cells: ${evaluation.fuelCells}`,
    `Active moderators: ${evaluation.activeModerators}`,
    `Active heat sinks: ${evaluation.activeHeatSinks.size}/${evaluation.heatSinks}`,
    `Active irradiators: ${evaluation.activeIrradiators}/${evaluation.irradiators}`,
    `Filled: ${filledCount}/${cellCount}`,
    `Air: ${airCount}`,
    "",
    "Game:",
    "FE/t: ?",
    "Generated heat: ?",
    "Cooling: ?",
    "Net cooling: ?",
  ].join("\n");
}

function formatRule(rule) {
  if (!rule || rule.kind === "none") return "none";
  if (rule.kind === "min") return `${rule.count}+ ${rule.target}`;
  if (rule.kind === "exact") return `exactly ${rule.count} ${rule.target}`;
  if (rule.kind === "between") return `between opposite ${rule.target}`;
  if (rule.kind === "all") return rule.rules.map(formatRule).join(" AND ");
  if (rule.kind === "any") return `(${rule.rules.map(formatRule).join(" OR ")})`;
  return JSON.stringify(rule);
}

function formatDebugText(result) {
  const { config, evaluation, grid } = result;
  const heatSinks = grid.filter((cell) => COMPONENT_BY_ID[cell.id]?.type === "heat_sink");

  const fuelCellLines = evaluation.stats.fuelCellBreakdown.map((cell) => [
    `(${cell.position.x},${cell.position.y},${cell.position.z})`,
    `links=${cell.linkedCells}`,
    `directLinks=${cell.directLinks}`,
    `moderatedLinks=${cell.moderatedLinks}`,
    `adjMods=${cell.adjacentModerators}`,
    `linkMods=${cell.linkModerators}`,
    `bonusMods=${cell.moderatorBonusCount}`,
    `energyMult=${cell.energyMultiplier.toFixed(3)}`,
    `heatMult=${cell.heatMultiplier.toFixed(3)}`,
    `FE=${cell.energy.toFixed(2)}`,
    `heat=${cell.heat.toFixed(2)}`,
  ].join(" "));

  const heatSinkLines = heatSinks.map((cell) => {
    const component = COMPONENT_BY_ID[cell.id];
    const active = evaluation.activeHeatSinks.has(keyOf(cell));

    return [
      `(${cell.x},${cell.y},${cell.z})`,
      component.symbol,
      component.name,
      active ? "active" : "inactive",
      `cooling=${active ? component.cooling : 0}`,
      `rule=${formatRule(component.rule)}`,
    ].join(" ");
  });

  return [
    formatSummaryText(result),
    "",
    "Fuel cell breakdown:",
    ...fuelCellLines,
    "",
    "Heat sink breakdown:",
    ...heatSinkLines,
    "",
    "Raw fuel inputs:",
    `Base FE/t: ${config.fuel.energy}`,
    `Base heat: ${config.fuel.heat}`,
  ].join("\n");
}

function publishLastResult(result) {
  const summaryText = formatSummaryText(result);
  const debugText = formatDebugText(result);

  lastResult = {
    ...result,
    debugText,
    summaryText,
  };

  window.lastReactorResult = lastResult;
  window.lastReactorSummaryText = summaryText;
  window.lastReactorDebugText = debugText;
}

function isStrictlyValidOutputCandidate(evaluation) {
  return isStrictlyValidCandidate(evaluation, "output");
}

function optimizeOutputWithCoolingBudget(grid, dimensions, fuel, constraints) {
  let bestGrid = cloneGrid(grid);
  let bestEvaluation = evaluateGrid(bestGrid, dimensions, fuel);
  let improved = true;
  let passes = 0;

  while (improved && passes < 4) {
    improved = false;
    passes += 1;

    const candidateCells = [...bestGrid]
      .filter((cell) => cell.id !== "fuel_cell")
      .sort(() => Math.random() - 0.5);

    for (const cell of candidateCells) {
      const replacementIds = cell.id === "moderator"
        ? ["fuel_cell"]
        : ["fuel_cell", "moderator"];

      for (const replacementId of replacementIds) {
        const candidateGrid = cloneGrid(bestGrid);
        setSymmetricCell(candidateGrid, dimensions, cell, replacementId, constraints);

        const candidateEvaluation = evaluateGrid(candidateGrid, dimensions, fuel);

        if (!isStrictlyValidOutputCandidate(candidateEvaluation)) {
          continue;
        }

        if (candidateEvaluation.stats.totalEnergy <= bestEvaluation.stats.totalEnergy) {
          continue;
        }

        bestGrid = candidateGrid;
        bestEvaluation = candidateEvaluation;
        improved = true;
        break;
      }
    }
  }

  return { evaluation: bestEvaluation, grid: bestGrid };
}

function optimizeIrradiationWithCoolingBudget(grid, dimensions, fuel, constraints) {
  let bestGrid = cloneGrid(grid);
  let bestEvaluation = evaluateGrid(bestGrid, dimensions, fuel);

  for (const cell of [...bestGrid].sort(() => Math.random() - 0.5)) {
    if (cell.id !== "irradiator" || bestEvaluation.activeCells.has(keyOf(cell))) {
      continue;
    }

    const candidateGrid = cloneGrid(bestGrid);
    setSymmetricCell(candidateGrid, dimensions, cell, "air", constraints);
    const candidateEvaluation = evaluateGrid(candidateGrid, dimensions, fuel);

    if (
      candidateEvaluation.stats.isStable &&
      candidateEvaluation.inactiveHeatSinks === 0 &&
      candidateEvaluation.inactiveIrradiators === 0 &&
      candidateEvaluation.stats.irradiationLines >= bestEvaluation.stats.irradiationLines
    ) {
      bestGrid = candidateGrid;
      bestEvaluation = candidateEvaluation;
    }
  }

  for (let attempt = 0; attempt < getCellCount(dimensions) * 8; attempt += 1) {
    const candidateGrid = cloneGrid(bestGrid);

    if (!placeIrradiatorLine(candidateGrid, dimensions, constraints)) {
      continue;
    }

    const candidateEvaluation = evaluateGrid(candidateGrid, dimensions, fuel);

    if (!candidateEvaluation.stats.isStable || candidateEvaluation.inactiveHeatSinks > 0 || candidateEvaluation.inactiveIrradiators > 0) {
      continue;
    }

    if (candidateEvaluation.stats.irradiationLines <= bestEvaluation.stats.irradiationLines) {
      continue;
    }

    bestGrid = candidateGrid;
    bestEvaluation = candidateEvaluation;
  }

  return { evaluation: bestEvaluation, grid: bestGrid };
}

const V2_MAX_ITERATIONS = 1_200;
const V2_MIN_ITERATIONS = 250;
const V2_GLOBAL_REPAIR_PASSES = 3;
const V2_LOCAL_REPAIR_PASSES = 2;
const V2_MOTIF_TRIES_PER_CELL = 18;
const V2_IRRADIATION_BATCH_LINES = 4;
const V2_IRRADIATION_BATCH_MARGIN = 120;
const V2_COOLING_FAILURES_BEFORE_FRESH_CHAIN = 5;
const V2_HEAT_SINK_IDS = COMPONENTS
  .filter((component) => component.type === "heat_sink")
  .sort((left, right) => (right.cooling ?? 0) - (left.cooling ?? 0))
  .map((component) => component.id);

function getV2Budget(dimensions) {
  const cellCount = getCellCount(dimensions);
  return {
    iterations: Math.min(V2_MAX_ITERATIONS, Math.max(V2_MIN_ITERATIONS, Math.floor(cellCount * 2))),
  };
}

function countAirCells(grid) {
  return grid.reduce((count, cell) => count + (cell.id === "air" ? 1 : 0), 0);
}

function scoreGridV2(evaluation, grid, goal) {
  const airCount = countAirCells(grid);
  const inactiveHeatPenalty = evaluation.inactiveHeatSinks * 2_000_000 + evaluation.inactiveCoolingPotential * 2_000;
  const instabilityPenalty = evaluation.stats.isStable ? 0 : Math.abs(evaluation.stats.netCooling) * 20_000 + 5_000_000;
  const inactiveIrradiatorPenalty = goal === "irradiation" ? evaluation.inactiveIrradiators * 1_500_000 : evaluation.inactiveIrradiators * 25_000;
  const airPenalty = airCount * (goal === "irradiation" ? 20_000 : 12_000);
  const stableBonus = evaluation.stats.isStable && evaluation.inactiveHeatSinks === 0 ? 5_000_000 : 0;

  if (goal === "irradiation") {
    const missingLinePenalty = evaluation.stats.irradiationLines > 0 ? 0 : 25_000_000;
    return (
      stableBonus +
      evaluation.stats.irradiationLines * 5_000_000 +
      evaluation.activeIrradiators * 250_000 +
      evaluation.fuelCells * 20_000 +
      evaluation.activeCooling * 2_000 +
      evaluation.stats.totalEnergy -
      airPenalty -
      inactiveHeatPenalty -
      inactiveIrradiatorPenalty -
      instabilityPenalty -
      missingLinePenalty
    );
  }

  if (goal === "fuel") {
    return (
      stableBonus +
      evaluation.fuelCells * 2_000_000 +
      evaluation.activeModerators * 100_000 +
      evaluation.stats.totalEnergy * 100 -
      airPenalty -
      inactiveHeatPenalty -
      inactiveIrradiatorPenalty -
      instabilityPenalty
    );
  }

  return (
    stableBonus +
    evaluation.stats.totalEnergy * 1_000 +
    evaluation.fuelCells * 100_000 +
    evaluation.activeModerators * 20_000 -
    airPenalty -
    inactiveHeatPenalty -
    inactiveIrradiatorPenalty -
    instabilityPenalty
  );
}

function evaluateV2(grid, config) {
  const evaluation = evaluateGrid(grid, config.dimensions, config.fuel);
  return {
    evaluation,
    score: scoreGridV2(evaluation, grid, config.goal),
  };
}

function isV2StrictlyValid(evaluation, goal) {
  return isStrictlyValidCandidate(evaluation, goal);
}

function isDisplayableBest(evaluation, goal) {
  return (
    evaluation?.stats?.isStable &&
    evaluation.inactiveHeatSinks === 0 &&
    (goal !== "irradiation" || evaluation.inactiveIrradiators === 0)
  );
}

function compareDisplayEvaluations(leftEvaluation, leftScore, rightEvaluation, rightScore, goal) {
  if (!leftEvaluation) return -1;
  if (!rightEvaluation) return 1;

  if (goal === "irradiation") {
    const lineDiff = leftEvaluation.stats.irradiationLines - rightEvaluation.stats.irradiationLines;
    if (lineDiff !== 0) return lineDiff;

    const irradiationDiff = leftEvaluation.stats.irradiation - rightEvaluation.stats.irradiation;
    if (irradiationDiff !== 0) return irradiationDiff;
  }

  if (goal === "output") {
    const energyDiff = leftEvaluation.stats.totalEnergy - rightEvaluation.stats.totalEnergy;
    if (energyDiff !== 0) return energyDiff;
  }

  if (goal === "fuel") {
    const fuelCellDiff = leftEvaluation.fuelCells - rightEvaluation.fuelCells;
    if (fuelCellDiff !== 0) return fuelCellDiff;
  }

  return leftScore - rightScore;
}

function canReplaceWithRole(existingId, roleId) {
  const existing = COMPONENT_BY_ID[existingId];
  return existingId === roleId || existing?.type === "air" || existing?.type === "heat_sink";
}

function getSymmetricRoleMap(roles, dimensions, constraints) {
  const roleByPosition = new Map();

  for (const role of roles) {
    for (const symmetricPosition of getSymmetricPositions(role.position, dimensions, constraints)) {
      const key = keyOf(symmetricPosition);
      const existingRole = roleByPosition.get(key);

      if (existingRole && existingRole !== role.id) {
        return null;
      }

      roleByPosition.set(key, role.id);
    }
  }

  return roleByPosition;
}

function canApplyRoles(grid, dimensions, constraints, roles) {
  const roleByPosition = getSymmetricRoleMap(roles, dimensions, constraints);

  if (!roleByPosition) {
    return false;
  }

  for (const [positionKey, roleId] of roleByPosition) {
    const [x, y, z] = positionKey.split(",").map(Number);
    const existing = getCell(grid, dimensions, { x, y, z });

    if (!canReplaceWithRole(existing.id, roleId)) {
      return false;
    }
  }

  return true;
}

function applyRoles(grid, dimensions, constraints, roles) {
  for (const role of roles) {
    setSymmetricCell(grid, dimensions, role.position, role.id, constraints);
  }
}

function isPlacedCoreActive(grid, evaluation, dimensions, constraints, cell, id) {
  if (id === "fuel_cell") {
    return true;
  }

  for (const position of getSymmetricPositions(cell, dimensions, constraints)) {
    const placedCell = getCell(grid, dimensions, position);

    if (placedCell.id === id && !evaluation.activeCells.has(keyOf(placedCell))) {
      return false;
    }
  }

  return true;
}

function getIrradiationLineRoles(start, direction) {
  return [
    { id: "fuel_cell", position: start },
    { id: "moderator", position: addPosition(start, direction) },
    {
      id: "irradiator",
      position: addPosition(start, {
        x: direction.x * 2,
        y: direction.y * 2,
        z: direction.z * 2,
      }),
    },
  ];
}

function tryAddIrradiationLine(grid, config, start, direction) {
  const roles = getIrradiationLineRoles(start, direction);

  if (!roles.every((role) => inBounds(role.position, config.dimensions))) {
    return null;
  }

  if (!canApplyRoles(grid, config.dimensions, config.constraints, roles)) {
    return null;
  }

  const candidateGrid = cloneGrid(grid);
  applyRoles(candidateGrid, config.dimensions, config.constraints, roles);
  const candidate = evaluateV2(candidateGrid, config);

  if (candidate.evaluation.inactiveHeatSinks > 0 || candidate.evaluation.inactiveIrradiators > 0) {
    return null;
  }

  return {
    ...candidate,
    grid: candidateGrid,
  };
}

function addBestIrradiationLine(grid, config, attempts) {
  const current = evaluateV2(grid, config);
  let best = null;
  const directions = DIRECTIONS.map((direction) => direction.delta);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const start = grid[randomCellIndex(grid)];
    const direction = randomItem(directions);
    const candidate = tryAddIrradiationLine(grid, config, start, direction);

    if (!candidate) {
      continue;
    }

    if (candidate.evaluation.stats.irradiationLines <= current.evaluation.stats.irradiationLines) {
      continue;
    }

    if (!best || candidate.score > best.score) {
      best = candidate;
    }
  }

  return best;
}

function addBestStableIrradiationLine(grid, config, attempts) {
  const current = evaluateV2(grid, config);
  let best = null;
  const directions = DIRECTIONS.map((direction) => direction.delta);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const start = grid[randomCellIndex(grid)];
    const direction = randomItem(directions);
    const candidate = tryAddIrradiationLine(grid, config, start, direction);

    if (!candidate) {
      continue;
    }

    const gainedLines = candidate.evaluation.stats.irradiationLines - current.evaluation.stats.irradiationLines;
    if (gainedLines <= 0) {
      continue;
    }

    if (!candidate.evaluation.stats.isStable) {
      continue;
    }

    if (candidate.evaluation.inactiveHeatSinks > 0 || candidate.evaluation.inactiveIrradiators > 0) {
      continue;
    }

    const generatedHeatGain = candidate.evaluation.stats.generatedHeat - current.evaluation.stats.generatedHeat;
    if (current.evaluation.stats.netCooling < generatedHeatGain) {
      continue;
    }

    if (
      !best ||
      gainedLines > best.gainedLines ||
      (gainedLines === best.gainedLines && candidate.score > best.score)
    ) {
      best = {
        ...candidate,
        gainedLines,
      };
    }
  }

  return best;
}

function tryAddIrradiationBatch(grid, config, targetLines = V2_IRRADIATION_BATCH_LINES) {
  let currentGrid = grid;
  let current = evaluateV2(currentGrid, config);
  const startingLines = current.evaluation.stats.irradiationLines;
  const attempts = Math.max(120, Math.min(700, Math.floor(getCellCount(config.dimensions) / 2)));

  while (current.evaluation.stats.irradiationLines - startingLines < targetLines) {
    const candidate = addBestStableIrradiationLine(currentGrid, config, attempts);

    if (!candidate) {
      break;
    }

    currentGrid = candidate.grid;
    current = {
      evaluation: candidate.evaluation,
      score: candidate.score,
    };
  }

  const gainedLines = current.evaluation.stats.irradiationLines - startingLines;

  if (gainedLines <= 0) {
    return null;
  }

  return {
    ...current,
    gainedLines,
    grid: currentGrid,
  };
}

function seedIrradiationCore(grid, config) {
  const requestedTarget = Math.max(0, Math.floor(config.targetIrradiationLines ?? 0));
  const hasSymmetry = config.constraints.symmetryX || config.constraints.symmetryY || config.constraints.symmetryZ;
  const autoTarget = hasSymmetry ? 2 : 4;
  const targetLines = requestedTarget > 0 ? requestedTarget : autoTarget;
  const attemptsPerLine = requestedTarget > 0
    ? Math.min(1_000, Math.max(200, getCellCount(config.dimensions)))
    : Math.min(200, getCellCount(config.dimensions));
  let currentGrid = grid;

  for (let step = 0; step < targetLines; step += 1) {
    const candidate = addBestIrradiationLine(currentGrid, config, attemptsPerLine);

    if (!candidate) {
      break;
    }

    currentGrid = candidate.grid;
  }

  return currentGrid;
}

function seedFuelCore(grid, config) {
  const { dimensions, constraints } = config;
  const step = config.goal === "fuel" ? 2 : 3;

  for (let y = 1; y < dimensions.height; y += step) {
    for (let z = 1; z < dimensions.depth; z += step) {
      for (let x = 1; x < dimensions.width; x += step) {
        const position = { x, y, z };
        setSymmetricCell(grid, dimensions, position, "fuel_cell", constraints);

        for (const direction of DIRECTIONS) {
          const neighbor = addPosition(position, direction.delta);
          if (inBounds(neighbor, dimensions)) {
            const existing = getCell(grid, dimensions, neighbor);
            if (existing.id === "air") {
              setSymmetricCell(grid, dimensions, neighbor, "moderator", constraints);
            }
          }
        }
      }
    }
  }

  forceFuelCell(grid, dimensions, constraints);
  return grid;
}

function buildInitialLayoutV2(config) {
  const grid = createGrid(config.dimensions, () => "air");

  if (config.goal === "irradiation") {
    return seedIrradiationCore(grid, config);
  }

  return seedFuelCore(grid, config);
}

function getCandidateHeatSinkIds(grid, dimensions, cell, evaluation, goal) {
  const activeNonHeatCells = getActiveNonHeatCells(grid, dimensions);
  return V2_HEAT_SINK_IDS.filter((id) => {
    const component = COMPONENT_BY_ID[id];
    return (
      isRuleSatisfiable(component.rule, goal) &&
      matchesRule(grid, dimensions, cell, component.rule, evaluation.activeHeatSinks, activeNonHeatCells)
    );
  });
}

function tryBestHeatSinkAt(grid, config, cell) {
  const current = evaluateV2(grid, config);
  const candidateIds = getCandidateHeatSinkIds(grid, config.dimensions, cell, current.evaluation, config.goal);
  let best = null;

  for (const id of candidateIds) {
    if (!canApplyCoolingRoles(grid, config.dimensions, config.constraints, [role(id, cell)])) {
      continue;
    }

    const candidateGrid = cloneGrid(grid);
    setSymmetricCell(candidateGrid, config.dimensions, cell, id, config.constraints);
    const candidate = evaluateV2(candidateGrid, config);

    if (candidate.evaluation.inactiveHeatSinks > 0) {
      continue;
    }

    if (config.goal === "irradiation" && candidate.evaluation.inactiveIrradiators > 0) {
      continue;
    }

    const coolingGain = candidate.evaluation.activeCooling - current.evaluation.activeCooling;
    if (coolingGain <= 0) {
      continue;
    }

    if (!best || candidate.score > best.score) {
      best = {
        ...candidate,
        grid: candidateGrid,
      };
    }
  }

  return best;
}

function oppositeDelta(delta) {
  return { x: -delta.x, y: -delta.y, z: -delta.z };
}

function scaleDelta(delta, multiplier) {
  return {
    x: delta.x * multiplier,
    y: delta.y * multiplier,
    z: delta.z * multiplier,
  };
}

function getPerpendicularDeltas(delta) {
  return DIRECTIONS
    .map((direction) => direction.delta)
    .filter((candidate) => (
      candidate.x !== delta.x ||
      candidate.y !== delta.y ||
      candidate.z !== delta.z
    ) && (
      candidate.x !== -delta.x ||
      candidate.y !== -delta.y ||
      candidate.z !== -delta.z
    ));
}

function role(id, position) {
  return { id, position };
}

function getCoolingMotifRoleSets(origin) {
  const motifs = [];
  const deltas = DIRECTIONS.map((direction) => direction.delta);

  for (const delta of deltas) {
    const opposite = oppositeDelta(delta);
    const forward = addPosition(origin, delta);
    const backward = addPosition(origin, opposite);

    motifs.push([
      role("gold", origin),
      role("redstone", forward),
      role("water", backward),
    ]);

    motifs.push([
      role("glowstone", origin),
      role("copper", forward),
      role("copper", backward),
    ]);

    motifs.push([
      role("obsidian", origin),
      role("glowstone", forward),
      role("glowstone", backward),
    ]);

    motifs.push([
      role("tin", origin),
      role("lapis", forward),
      role("lapis", backward),
    ]);

    motifs.push([
      role("enderium", origin),
      role("end_stone", forward),
    ]);

    motifs.push([
      role("liquid_helium", origin),
      role("redstone", forward),
    ]);

    motifs.push([
      role("boron", origin),
      role("quartz", forward),
    ]);

    motifs.push([
      role("platinum", origin),
      role("cobalt", forward),
    ]);

    motifs.push([
      role("carobbiite", origin),
      role("end_stone", forward),
      role("enderium", addPosition(origin, scaleDelta(delta, 2))),
    ]);

    for (const perpendicular of getPerpendicularDeltas(delta)) {
      const side = addPosition(origin, perpendicular);

      motifs.push([
        role("gold", origin),
        role("redstone", forward),
        role("water", side),
        role("iron", backward),
        role("lead", addPosition(origin, scaleDelta(opposite, 2))),
      ]);

      motifs.push([
        role("fluorite", origin),
        role("gold", forward),
        role("prismarine", side),
        role("redstone", addPosition(origin, scaleDelta(delta, 2))),
        role("water", addPosition(forward, perpendicular)),
      ]);

      motifs.push([
        role("aluminum", origin),
        role("quartz", forward),
        role("lapis", side),
      ]);

      motifs.push([
        role("diamond", origin),
        role("copper", forward),
        role("quartz", side),
        role("glowstone", addPosition(origin, scaleDelta(delta, 2))),
      ]);

      motifs.push([
        role("liquid_nitrogen", origin),
        role("purpur", forward),
        role("copper", side),
        role("iron", addPosition(origin, scaleDelta(delta, 2))),
        role("glowstone", addPosition(origin, scaleDelta(perpendicular, 2))),
      ]);
    }
  }

  return motifs;
}

function canApplyCoolingRoles(grid, dimensions, constraints, roles) {
  const roleByPosition = getSymmetricRoleMap(roles, dimensions, constraints);
  let changesAir = false;

  if (!roleByPosition) {
    return false;
  }

  for (const [positionKey, roleId] of roleByPosition) {
    const [x, y, z] = positionKey.split(",").map(Number);
    const position = { x, y, z };

    if (!inBounds(position, dimensions)) {
      return false;
    }

    const existing = getCell(grid, dimensions, position);
    const existingComponent = COMPONENT_BY_ID[existing.id];

    if (existing.id !== roleId && existing.id !== "air") {
      return false;
    }

    if (existing.id === "air") {
      changesAir = true;
    }

    if (existing.id === roleId && existingComponent?.type !== "heat_sink") {
      return false;
    }
  }

  return changesAir;
}

function tryCoolingMotifAt(grid, config, cell) {
  const current = evaluateV2(grid, config);
  let best = null;
  const motifSamples = getCoolingMotifRoleSets(cell)
    .sort(() => Math.random() - 0.5)
    .slice(0, V2_MOTIF_TRIES_PER_CELL);

  for (const roles of motifSamples) {
    if (!canApplyCoolingRoles(grid, config.dimensions, config.constraints, roles)) {
      continue;
    }

    const candidateGrid = cloneGrid(grid);
    applyRoles(candidateGrid, config.dimensions, config.constraints, roles);
    const candidate = evaluateV2(candidateGrid, config);

    if (candidate.evaluation.inactiveHeatSinks > 0) {
      continue;
    }

    if (config.goal === "irradiation" && candidate.evaluation.inactiveIrradiators > 0) {
      continue;
    }

    const coolingGain = candidate.evaluation.activeCooling - current.evaluation.activeCooling;
    if (coolingGain <= 0) {
      continue;
    }

    if (!best || candidate.score > best.score) {
      best = {
        ...candidate,
        grid: candidateGrid,
      };
    }
  }

  return best;
}

function repairCoolingMotifsV2(grid, config, regionKeys = null) {
  let currentGrid = grid;
  let current = evaluateV2(currentGrid, config);
  const cells = getRepairCells(currentGrid, regionKeys);
  const attemptLimit = regionKeys
    ? Math.min(18, cells.length)
    : Math.min(Math.max(20, Math.floor(getCellCount(config.dimensions) / 48)), 80, cells.length);
  let changed = false;

  for (const cell of cells.slice(0, attemptLimit)) {
    const candidate = tryCoolingMotifAt(currentGrid, config, cell);

    if (!candidate) {
      continue;
    }

    if (candidate.score <= current.score && candidate.evaluation.activeCooling <= current.evaluation.activeCooling) {
      continue;
    }

    currentGrid = candidate.grid;
    current = candidate;
    changed = true;
  }

  return { changed, grid: currentGrid };
}

function getRepairCells(grid, regionKeys = null) {
  const cells = regionKeys
    ? grid.filter((cell) => regionKeys.has(keyOf(cell)))
    : grid;

  return cells.filter((cell) => cell.id === "air").sort(() => Math.random() - 0.5);
}

function repairCoolingV2(grid, config, regionKeys = null, passes = V2_GLOBAL_REPAIR_PASSES) {
  let currentGrid = grid;

  for (let pass = 0; pass < passes; pass += 1) {
    let changed = false;

    for (const cell of getRepairCells(currentGrid, regionKeys)) {
      const candidate = tryBestHeatSinkAt(currentGrid, config, cell);

      if (!candidate) {
        continue;
      }

      currentGrid = candidate.grid;
      changed = true;
    }

    const motifResult = repairCoolingMotifsV2(currentGrid, config, regionKeys);
    currentGrid = motifResult.grid;
    changed = changed || motifResult.changed;

    if (!changed) {
      break;
    }
  }

  return currentGrid;
}

function repairCoolingOnlyV2(grid, config, regionKeys = null, aggressive = false) {
  let currentGrid = repairCoolingV2(
    grid,
    config,
    regionKeys,
    aggressive ? V2_GLOBAL_REPAIR_PASSES + 2 : V2_LOCAL_REPAIR_PASSES,
  );

  if (aggressive) {
    for (let pass = 0; pass < 2; pass += 1) {
      const motifResult = repairCoolingMotifsV2(currentGrid, config, regionKeys);

      if (!motifResult.changed) {
        break;
      }

      currentGrid = repairCoolingV2(motifResult.grid, config, regionKeys, V2_LOCAL_REPAIR_PASSES);
    }
  }

  return currentGrid;
}

function spendCoolingWithCoreV2(grid, config, regionKeys = null) {
  let currentGrid = grid;
  let current = evaluateV2(currentGrid, config);
  const cells = getRepairCells(currentGrid, regionKeys);
  const replacementIds = config.goal === "irradiation"
    ? ["fuel_cell", "moderator"]
    : ["fuel_cell", "moderator"];

  for (const cell of cells) {
    let best = null;

    for (const id of replacementIds) {
      const candidateGrid = cloneGrid(currentGrid);
      setSymmetricCell(candidateGrid, config.dimensions, cell, id, config.constraints);
      const candidate = evaluateV2(candidateGrid, config);

      if (!isPlacedCoreActive(candidateGrid, candidate.evaluation, config.dimensions, config.constraints, cell, id)) {
        continue;
      }

      if (candidate.evaluation.inactiveHeatSinks > 0 || !candidate.evaluation.stats.isStable) {
        continue;
      }

      if (config.goal === "irradiation" && candidate.evaluation.inactiveIrradiators > 0) {
        continue;
      }

      if (!best || candidate.score > best.score) {
        best = {
          ...candidate,
          grid: candidateGrid,
        };
      }
    }

    if (best && best.score > current.score) {
      currentGrid = best.grid;
      current = best;
    }
  }

  return currentGrid;
}

function repairCoreSupportsV2(grid, config, regionKeys = null) {
  let currentGrid = grid;
  let current = evaluateV2(currentGrid, config);
  const replacementIds = config.goal === "irradiation"
    ? ["fuel_cell", "moderator"]
    : ["fuel_cell", "moderator"];

  for (const cell of getRepairCells(currentGrid, regionKeys)) {
    let best = null;

    for (const id of replacementIds) {
      const candidateGrid = cloneGrid(currentGrid);
      setSymmetricCell(candidateGrid, config.dimensions, cell, id, config.constraints);
      const candidate = evaluateV2(candidateGrid, config);

      if (!isPlacedCoreActive(candidateGrid, candidate.evaluation, config.dimensions, config.constraints, cell, id)) {
        continue;
      }

      if (config.goal === "irradiation" && candidate.evaluation.inactiveIrradiators > 0) {
        continue;
      }

      const repairsInactiveHeat = candidate.evaluation.inactiveHeatSinks < current.evaluation.inactiveHeatSinks;
      const improvesScore = candidate.score > current.score;

      if (!repairsInactiveHeat && !improvesScore) {
        continue;
      }

      if (!best || candidate.score > best.score) {
        best = {
          ...candidate,
          grid: candidateGrid,
        };
      }
    }

    if (best) {
      currentGrid = best.grid;
      current = best;
    }
  }

  return currentGrid;
}

function repairLayoutV2(grid, config, regionKeys = null) {
  let currentGrid = grid;

  currentGrid = repairCoreSupportsV2(currentGrid, config, regionKeys);
  currentGrid = repairCoolingV2(currentGrid, config, regionKeys, regionKeys ? V2_LOCAL_REPAIR_PASSES : V2_GLOBAL_REPAIR_PASSES);

  const evaluation = evaluateGrid(currentGrid, config.dimensions, config.fuel);
  if (evaluation.stats.isStable) {
    currentGrid = spendCoolingWithCoreV2(currentGrid, config, regionKeys);
  }

  return currentGrid;
}

function getIrradiationCoolingSpendThreshold() {
  return V2_IRRADIATION_BATCH_LINES * 30 + V2_IRRADIATION_BATCH_MARGIN;
}

function buildIrradiationIterationCandidate(grid, config, coolingSearchFailures, stalledIterations, iteration) {
  const current = evaluateV2(grid, config);
  const canSpendCooling = (
    current.evaluation.stats.isStable &&
    current.evaluation.inactiveHeatSinks === 0 &&
    current.evaluation.inactiveIrradiators === 0 &&
    current.evaluation.stats.netCooling >= getIrradiationCoolingSpendThreshold()
  );

  if (canSpendCooling) {
    const batch = tryAddIrradiationBatch(grid, config);

    if (batch) {
      return {
        action: `spent cooling for +${batch.gainedLines} irradiation line(s)`,
        ...batch,
      };
    }
  }

  const aggressive = coolingSearchFailures >= V2_COOLING_FAILURES_BEFORE_FRESH_CHAIN;
  const source = aggressive
    ? destroyCoolingRegionV2(
      grid,
      config,
      Math.max(stalledIterations, V2_COOLING_FAILURES_BEFORE_FRESH_CHAIN),
    )
    : { grid, regionKeys: null };
  const candidateGrid = repairCoolingOnlyV2(source.grid, config, source.regionKeys, aggressive);
  const candidate = evaluateV2(candidateGrid, config);

  return {
    action: aggressive
      ? "fresh cooling chain search"
      : "cooling search",
    evaluation: candidate.evaluation,
    grid: candidateGrid,
    score: candidate.score,
  };
}

function getBoxRegion(center, dimensions, size) {
  const keys = new Set();
  const xMin = center.x - Math.floor((size.x - 1) / 2);
  const yMin = center.y - Math.floor((size.y - 1) / 2);
  const zMin = center.z - Math.floor((size.z - 1) / 2);

  for (let y = yMin; y < yMin + size.y; y += 1) {
    for (let z = zMin; z < zMin + size.z; z += 1) {
      for (let x = xMin; x < xMin + size.x; x += 1) {
        const position = { x, y, z };
        if (inBounds(position, dimensions)) {
          keys.add(keyOf(position));
        }
      }
    }
  }

  return keys;
}

function countAirInRegion(grid, dimensions, regionKeys) {
  let airCount = 0;

  for (const key of regionKeys) {
    const [x, y, z] = key.split(",").map(Number);
    if (getCell(grid, dimensions, { x, y, z }).id === "air") {
      airCount += 1;
    }
  }

  return airCount;
}

function getAirBiasedCenter(grid, dimensions, sampleCount = 20) {
  let bestCell = grid[randomCellIndex(grid)];
  let bestAirCount = Number.NEGATIVE_INFINITY;

  for (let sample = 0; sample < sampleCount; sample += 1) {
    const cell = grid[randomCellIndex(grid)];
    const regionKeys = getBoxRegion(cell, dimensions, { x: 5, y: 5, z: 5 });
    const airCount = countAirInRegion(grid, dimensions, regionKeys);

    if (airCount > bestAirCount) {
      bestAirCount = airCount;
      bestCell = cell;
    }
  }

  return bestCell;
}

function getDestroyShape(config, stalledIterations) {
  const cellCount = getCellCount(config.dimensions);

  if (cellCount < 512) {
    return { x: 3, y: 3, z: 3, airBiased: false };
  }

  const roll = Math.random();
  const stagnationBonus = stalledIterations >= 100 ? 0.18 : stalledIterations >= 50 ? 0.08 : 0;

  if (roll < 0.70 - stagnationBonus) {
    return { x: 5, y: 5, z: 5, airBiased: stalledIterations >= 50 };
  }

  if (roll < 0.88) {
    const axis = randomItem(["x", "y", "z"]);
    if (axis === "x") return { x: 3, y: 8, z: 8, airBiased: true };
    if (axis === "y") return { x: 8, y: 3, z: 8, airBiased: true };
    return { x: 8, y: 8, z: 3, airBiased: true };
  }

  const axis = randomItem(["x", "y", "z"]);
  if (axis === "x") return { x: 2, y: config.dimensions.height, z: config.dimensions.depth, airBiased: true };
  if (axis === "y") return { x: config.dimensions.width, y: 2, z: config.dimensions.depth, airBiased: true };
  return { x: config.dimensions.width, y: config.dimensions.height, z: 2, airBiased: true };
}

function destroyRegionV2(grid, config, stalledIterations = 0) {
  const nextGrid = cloneGrid(grid);
  const shape = getDestroyShape(config, stalledIterations);
  const center = shape.airBiased
    ? getAirBiasedCenter(nextGrid, config.dimensions)
    : nextGrid[randomCellIndex(nextGrid)];
  const regionKeys = getBoxRegion(center, config.dimensions, shape);
  const expandedRegionKeys = new Set(regionKeys);

  for (const cell of nextGrid) {
    if (regionKeys.has(keyOf(cell))) {
      for (const symmetricPosition of getSymmetricPositions(cell, config.dimensions, config.constraints)) {
        expandedRegionKeys.add(keyOf(symmetricPosition));
      }
      setSymmetricCell(nextGrid, config.dimensions, cell, "air", config.constraints);
    }
  }

  return {
    grid: nextGrid,
    shape,
    regionKeys: expandedRegionKeys,
  };
}

function destroyCoolingRegionV2(grid, config, stalledIterations = 0) {
  const nextGrid = cloneGrid(grid);
  const shape = getDestroyShape(config, stalledIterations);
  const center = shape.airBiased
    ? getAirBiasedCenter(nextGrid, config.dimensions)
    : nextGrid[randomCellIndex(nextGrid)];
  const regionKeys = getBoxRegion(center, config.dimensions, shape);
  const expandedRegionKeys = new Set(regionKeys);

  for (const cell of nextGrid) {
    if (!regionKeys.has(keyOf(cell))) {
      continue;
    }

    for (const symmetricPosition of getSymmetricPositions(cell, config.dimensions, config.constraints)) {
      expandedRegionKeys.add(keyOf(symmetricPosition));
      const symmetricCell = getCell(nextGrid, config.dimensions, symmetricPosition);
      const component = COMPONENT_BY_ID[symmetricCell.id];

      if (symmetricCell.id === "air" || component?.type === "heat_sink") {
        symmetricCell.id = "air";
      }
    }
  }

  return {
    grid: nextGrid,
    shape,
    regionKeys: expandedRegionKeys,
  };
}

function shouldAcceptV2(candidateScore, currentScore, iteration, maxIterations) {
  if (candidateScore >= currentScore) {
    return true;
  }

  const temperature = 1 - iteration / maxIterations;
  return Math.random() < 0.05 * temperature;
}

function shouldAcceptIrradiationCandidate(candidate, currentEvaluation, currentScore, iteration, maxIterations) {
  const candidateEvaluation = candidate.evaluation;
  const gainedLines = candidateEvaluation.stats.irradiationLines - currentEvaluation.stats.irradiationLines;
  const gainedNetCooling = candidateEvaluation.stats.netCooling - currentEvaluation.stats.netCooling;
  const cleanCandidate = candidateEvaluation.inactiveHeatSinks === 0 && candidateEvaluation.inactiveIrradiators === 0;

  if (cleanCandidate && gainedLines > 0 && candidateEvaluation.stats.isStable) {
    return true;
  }

  if (cleanCandidate && gainedLines >= 0 && gainedNetCooling > 0) {
    return true;
  }

  return shouldAcceptV2(candidate.score, currentScore, iteration, maxIterations);
}

export async function runGenerator() {
  const runId = activeRunId + 1;
  activeRunId = runId;
  const config = getConfig();
  const startedAt = performance.now();
  const budget = getV2Budget(config.dimensions);
  let totalIterations = 0;
  let session = 0;
  let sessionIteration = 0;
  let sessionStartedAt = startedAt;
  let lastProgressUpdateAt = performance.now();
  let lastLayerPreviewUpdateAt = 0;
  let currentGrid = null;
  let currentEvaluation = null;
  let currentScore = Number.NEGATIVE_INFINITY;
  let bestGrid = null;
  let bestEvaluation = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestStrictGrid = null;
  let bestStrictEvaluation = null;
  let bestStrictScore = Number.NEGATIVE_INFINITY;
  let displayedBestGrid = null;
  let displayedBestEvaluation = null;
  let displayedBestScore = Number.NEGATIVE_INFINITY;
  let sessionBestGrid = null;
  let sessionBestEvaluation = null;
  let sessionBestScore = Number.NEGATIVE_INFINITY;
  let sessionDisplayedBestGrid = null;
  let sessionDisplayedBestEvaluation = null;
  let sessionDisplayedBestScore = Number.NEGATIVE_INFINITY;
  let stalledIterations = 0;
  let coolingSearchFailures = 0;
  let livePreviewGrid = null;
  let livePreviewEvaluation = null;
  const history = [];
  const iterationDebug = [];

  function pushIterationDebug(entry) {
    iterationDebug.unshift(entry);

    if (iterationDebug.length > 10) {
      iterationDebug.length = 10;
    }

    setIterationDebugHtml(buildIterationDebugHtml(iterationDebug));
  }

  function recordCandidate(grid, evaluation, score) {
    let improvedDisplay = false;

    if (score > bestScore) {
      bestGrid = cloneGrid(grid);
      bestEvaluation = evaluation;
      bestScore = score;
    }

    if (score > sessionBestScore) {
      sessionBestGrid = cloneGrid(grid);
      sessionBestEvaluation = evaluation;
      sessionBestScore = score;
    }

    if (isV2StrictlyValid(evaluation, config.goal) && score > bestStrictScore) {
      bestStrictGrid = cloneGrid(grid);
      bestStrictEvaluation = evaluation;
      bestStrictScore = score;
    }

    if (
      isDisplayableBest(evaluation, config.goal) &&
      compareDisplayEvaluations(evaluation, score, displayedBestEvaluation, displayedBestScore, config.goal) > 0
    ) {
      displayedBestGrid = cloneGrid(grid);
      displayedBestEvaluation = evaluation;
      displayedBestScore = score;
      improvedDisplay = true;
    }

    if (
      isDisplayableBest(evaluation, config.goal) &&
      compareDisplayEvaluations(evaluation, score, sessionDisplayedBestEvaluation, sessionDisplayedBestScore, config.goal) > 0
    ) {
      sessionDisplayedBestGrid = cloneGrid(grid);
      sessionDisplayedBestEvaluation = evaluation;
      sessionDisplayedBestScore = score;
    }

    return improvedDisplay;
  }

  async function updateProgress(force = false) {
    const now = performance.now();

    if (!force && now - lastProgressUpdateAt < PROGRESS_UPDATE_INTERVAL_MS) {
      return;
    }

    lastProgressUpdateAt = now;
    const elapsedMs = now - startedAt;
    const previewGrid = displayedBestGrid ?? currentGrid;
    const previewEvaluation = displayedBestEvaluation ?? currentEvaluation;
    const shouldUpdatePreview = previewGrid && now - lastLayerPreviewUpdateAt >= LAYER_PREVIEW_UPDATE_INTERVAL_MS;

    if (shouldUpdatePreview) {
      livePreviewGrid = previewGrid;
      livePreviewEvaluation = previewEvaluation;
      lastLayerPreviewUpdateAt = now;
    }

    setPreviewHtml(buildProgressHtml(
      {
        bestEvaluation: previewEvaluation ?? { activeCooling: 0 },
        bestMetric: getDisplayMetric(previewEvaluation, config.goal),
        currentScore,
        currentMetric: getDisplayMetric(currentEvaluation, config.goal),
        elapsedMs,
        iteration: sessionIteration,
        iterationBudget: budget.iterations,
        phase: `session ${session}`,
        totalIterations: sessionIteration,
        totalPlannedIterations: budget.iterations,
      },
      livePreviewGrid,
      config.dimensions,
      livePreviewEvaluation,
    ));

    setScore(displayedBestEvaluation ? getDisplayMetric(displayedBestEvaluation, config.goal) : "Searching stable result...");
    setTime(`${((performance.now() - startedAt) / 1000).toFixed(2)}s`);
    await waitForRender();
  }

  setStatus("Running");
  setPreviewHtml(buildProgressHtml({
    bestEvaluation: { activeCooling: 0 },
    bestMetric: "-",
    currentScore: "-",
    currentMetric: "-",
    elapsedMs: 0,
    iteration: 0,
    iterationBudget: budget.iterations,
    phase: "v2 lns",
    totalIterations: 0,
    totalPlannedIterations: budget.iterations,
  }));
  setScore("Searching...");
  setTime("0.00s");
  setIterationDebugHtml(buildIterationDebugHtml(iterationDebug));
  setRunHistoryHtml(buildHistoryHtml(history, config.goal));
  log(`V2 long optimizer started with goal "${config.goal}".`);
  log(`V2 session budget: ${budget.iterations} destroy/repair iteration(s).`);
  if (config.goal === "irradiation" && config.targetIrradiationLines > 0) {
    log(`Target irradiation lines enabled: ${config.targetIrradiationLines}.`);
  }
  console.info("V2 optimizer started.", config);
  await waitForRender();

  if (config.constraints.symmetryX || config.constraints.symmetryY || config.constraints.symmetryZ) {
    log(
      `Symmetry enabled: X=${config.constraints.symmetryX}, Y=${config.constraints.symmetryY}, Z=${config.constraints.symmetryZ}.`,
    );
  }

  while (runId === activeRunId) {
    session += 1;
    sessionIteration = 0;
    sessionStartedAt = performance.now();
    sessionBestGrid = null;
    sessionBestEvaluation = null;
    sessionBestScore = Number.NEGATIVE_INFINITY;
    sessionDisplayedBestGrid = null;
    sessionDisplayedBestEvaluation = null;
    sessionDisplayedBestScore = Number.NEGATIVE_INFINITY;
    stalledIterations = 0;
    coolingSearchFailures = 0;
    currentGrid = config.goal === "irradiation"
      ? repairCoolingOnlyV2(buildInitialLayoutV2(config), config, null, true)
      : repairLayoutV2(buildInitialLayoutV2(config), config);
    const initial = evaluateV2(currentGrid, config);
    currentEvaluation = initial.evaluation;
    currentScore = initial.score;
    if (recordCandidate(currentGrid, currentEvaluation, currentScore)) {
      stalledIterations = 0;
    }
    log(
      `Session ${session} started: lines=${currentEvaluation.stats.irradiationLines}, air=${countAirCells(currentGrid)}, heat sinks=${currentEvaluation.activeHeatSinks.size}/${currentEvaluation.heatSinks}, stable=${currentEvaluation.stats.isStable}.`,
    );
    if (config.goal === "irradiation" && config.targetIrradiationLines > 0 && currentEvaluation.stats.irradiationLines < config.targetIrradiationLines) {
      log(`Target line packing stopped at ${currentEvaluation.stats.irradiationLines}/${config.targetIrradiationLines} line(s) before cooling repair.`);
    }
    await updateProgress(true);

    for (let iteration = 1; iteration <= budget.iterations; iteration += 1) {
      if (runId !== activeRunId) {
        log(`V2 optimizer paused after ${totalIterations} iteration(s).`);
        return;
      }

      sessionIteration = iteration;
      totalIterations += 1;

      const previousEvaluation = currentEvaluation;
      const step = config.goal === "irradiation"
        ? buildIrradiationIterationCandidate(currentGrid, config, coolingSearchFailures, stalledIterations, iteration)
        : null;
      const destroyed = step ? null : destroyRegionV2(currentGrid, config, stalledIterations);
      const candidateGrid = step ? step.grid : repairLayoutV2(destroyed.grid, config, destroyed.regionKeys);
      const candidate = step ?? evaluateV2(candidateGrid, config);

      const shouldAccept = config.goal === "irradiation"
        ? shouldAcceptIrradiationCandidate(candidate, currentEvaluation, currentScore, iteration, budget.iterations)
        : shouldAcceptV2(candidate.score, currentScore, iteration, budget.iterations);

      if (shouldAccept) {
        currentGrid = candidateGrid;
        currentEvaluation = candidate.evaluation;
        currentScore = candidate.score;
      }

      pushIterationDebug({
        accepted: shouldAccept,
        airCount: countAirCells(candidateGrid),
        evaluation: candidate.evaluation,
        iteration,
        phase: step?.action ?? "destroy/repair",
        session,
      });

      if (config.goal === "irradiation") {
        const gainedLines = currentEvaluation.stats.irradiationLines - previousEvaluation.stats.irradiationLines;
        const gainedNetCooling = currentEvaluation.stats.netCooling - previousEvaluation.stats.netCooling;

        if (gainedLines > 0 || gainedNetCooling > 0) {
          coolingSearchFailures = 0;
        } else {
          coolingSearchFailures += 1;
        }
      }

      if (recordCandidate(candidateGrid, candidate.evaluation, candidate.score)) {
        stalledIterations = 0;
      } else {
        stalledIterations += 1;
      }
      await updateProgress(false);
    }

    let sessionGrid = sessionDisplayedBestGrid ?? sessionBestGrid ?? currentGrid;
    let sessionEvaluation = sessionDisplayedBestEvaluation ?? sessionBestEvaluation ?? currentEvaluation;
    let sessionScore = sessionDisplayedBestGrid ? sessionDisplayedBestScore : sessionBestScore;

    if (config.goal === "output" && sessionEvaluation.stats.isStable) {
      const optimized = optimizeOutputWithCoolingBudget(sessionGrid, config.dimensions, config.fuel, config.constraints);

      if (optimized.evaluation.stats.totalEnergy > sessionEvaluation.stats.totalEnergy) {
        sessionGrid = optimized.grid;
        sessionEvaluation = optimized.evaluation;
        sessionScore = scoreGridV2(sessionEvaluation, sessionGrid, config.goal);
        recordCandidate(sessionGrid, sessionEvaluation, sessionScore);
        log(`Session ${session} output pass improved FE/t to ${sessionEvaluation.stats.totalEnergy.toFixed(2)}.`);
      }
    }

    if (config.goal === "irradiation" && sessionEvaluation.stats.isStable) {
      const optimized = optimizeIrradiationWithCoolingBudget(sessionGrid, config.dimensions, config.fuel, config.constraints);

      if (
        optimized.evaluation.inactiveIrradiators === 0 &&
        optimized.evaluation.inactiveHeatSinks === 0 &&
        optimized.evaluation.stats.irradiationLines > sessionEvaluation.stats.irradiationLines
      ) {
        sessionGrid = optimized.grid;
        sessionEvaluation = optimized.evaluation;
        sessionScore = scoreGridV2(sessionEvaluation, sessionGrid, config.goal);
        recordCandidate(sessionGrid, sessionEvaluation, sessionScore);
        log(`Session ${session} irradiation pass improved lines to ${sessionEvaluation.stats.irradiationLines}.`);
      }
    }

    const globalGrid = displayedBestGrid ?? sessionGrid;
    const globalEvaluation = displayedBestEvaluation ?? sessionEvaluation;
    const globalScore = displayedBestGrid ? displayedBestScore : sessionScore;

    publishLastResult({
      config,
      evaluation: globalEvaluation,
      grid: globalGrid,
      score: globalScore,
    });
    const sessionResult = {
      config,
      evaluation: sessionEvaluation,
      grid: sessionGrid,
      score: sessionScore,
    };
    history.unshift({
      airCount: countAirCells(sessionGrid),
      elapsedMs: performance.now() - sessionStartedAt,
      evaluation: sessionEvaluation,
      result: sessionResult,
      session,
      summaryText: formatSummaryText(sessionResult),
    });
    if (history.length > 20) {
      history.length = 20;
    }
    window.reactorRunHistory = history;
    setRunHistoryHtml(buildHistoryHtml(history, config.goal));
    setPreviewHtml(buildResultHtml(globalGrid, config.dimensions, globalEvaluation, {
      bestMetric: getDisplayMetric(globalEvaluation, config.goal),
      bestScore: globalScore,
      goal: config.goal,
      totalIterations,
    }));
    setComponentsTableRows(buildComponentsTableHtml(globalGrid, globalEvaluation));
    setScore(getDisplayMetric(globalEvaluation, config.goal));
    setTime(`${((performance.now() - startedAt) / 1000).toFixed(2)}s`);
    setStatus("Running long search");
    log(
      `Session ${session} completed. Session result=${getDisplayMetric(sessionEvaluation, config.goal)}; global best=${getDisplayMetric(globalEvaluation, config.goal)}; air=${countAirCells(globalGrid)}.`,
    );
    await waitForRender();
  }
}

export function pauseGenerator() {
  activeRunId += 1;
  setStatus("Paused");
  log("Pause requested.");
}

export function resetGenerator() {
  activeRunId += 1;
  getElements().form?.reset();
  resetOutput();
}

export function exportGeneratorConfig() {
  const config = getConfig();
  log("JSON export triggered.");
  console.log(JSON.stringify(config, null, 2));
}

export function exportGeneratorSummary() {
  if (!lastResult) {
    log("No generated reactor to export yet.");
    return;
  }

  log("Summary export triggered. Use copy(window.lastReactorSummaryText) in the console.");
  console.log(lastResult.summaryText);
}

export function exportGeneratorDebug() {
  if (!lastResult) {
    log("No generated reactor to export yet.");
    return;
  }

  log("Debug export triggered. Use copy(window.lastReactorDebugText) in the console.");
  console.log(lastResult.debugText);
}
