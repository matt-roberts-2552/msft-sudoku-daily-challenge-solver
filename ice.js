const fs = require("fs");
const sharp = require("sharp");
const readline = require("readline");
const { captureBoard, createContrastImage } = require("./lib/image");
const { withSudokuPage, scanBoard } = require("./lib/browser");
const { solve, validateGivens, printBoard } = require("./lib/solver");
const { BOARD } = require("./config");
const { CROP_FILE, CONTRAST_FILE, DEBUG_UNEXPECTED_FILE } = require("./lib/paths");
const {
    sleep,
    promptShouldEnter,
    createExitWatcher,
    getCellCoords,
    focusBoard,
    clickScreenPoint,
    typeDigitAtCell,
    pressKey
} = require("./lib/input");
const {
    assertGameWindowOpen,
    captureScreenBuffer,
    saveDebugScreenshot,
    isBoardVisible,
    inspectCells
} = require("./lib/screen");

// Owned exclusively by ice.js (not overridden by calibration.json or calibration-daily.json).
const DELAYS = {
    moveDelayMs: 100,
    clickHoldMs: 100,
    clickToTypeDelayMs: 200,
    keyPressDelayMs: 150,
    cellDelayMs: 750
};

const DRY_RUN = false;
const MAX_MOVES = 30;
const AUTO_ENTER_MOVES = true;
const STOP_KEY = "Escape";

const SUDOKU_URL = "https://sudokuspoiler.com/sudoku/9";
const SCAN_PATH = "/sudoku/9/scan";

const CONTRAST_MULTIPLIER = 4;
const CONTRAST_OFFSET = -100;
// Attempt 1 always uses CONTRAST_MULTIPLIER / CONTRAST_OFFSET (4, -100).
// These run only if attempt 1 fails, reusing the same open Chrome session.
const ICE_RETRY_PROFILES = [
    { label: "medium contrast (3, -70)", multiplier: 3, offset: -70 },
    { label: "soft contrast (2, -40)", multiplier: 2, offset: -40 },
    { label: "raw crop", raw: true }
];
const ICE_MIN_PIXEL_FRACTION = 0.3;

const ICE_CELL_INSET_FRACTION = 0.20; // pulls flanking samples off the beveled rim
const ICE_CRACK_DIP_THRESHOLD = 30;   // raised from 20 to ignore subtle sheen/highlights
const ICE_EDGE_DIFF_THRESHOLD = 22;   // secondary diagnostic metric

// Starting crack-coverage cutoffs (verify in `n` mode via the sorted log).
const ICE_HP_3_MAX_CRACK = 0.025;     // <= 2.5% crack pixels -> 3 HP (intact)
const ICE_HP_2_MAX_CRACK = 0.15;     // <= 15% crack pixels -> 2 HP (partly cracked)

// ---------- ICE DETECTION ----------

function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;

    let h = 0;
    let s = 0;
    const l = (max + min) / 2;

    if (delta !== 0) {
        s = delta / (1 - Math.abs(2 * l - 1));

        switch (max) {
            case r:
                h = 60 * (((g - b) / delta) % 6);
                break;
            case g:
                h = 60 * ((b - r) / delta + 2);
                break;
            default:
                h = 60 * ((r - g) / delta + 4);
                break;
        }
    }

    if (h < 0) h += 360;

    return { h, s, l };
}

function isDarkBlue(r, g, b) {
    return (
        b < 150 &&
        b > r * 1.15 &&
        b >= g * 0.75 &&
        r < 100
    );
}

async function detectBoardBounds() {
    const { data, info } = await sharp(CROP_FILE)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;

    const rowCounts = new Array(height).fill(0);
    const colCounts = new Array(width).fill(0);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * channels;

            if (
                isDarkBlue(
                    data[offset],
                    data[offset + 1],
                    data[offset + 2]
                )
            ) {
                rowCounts[y]++;
                colCounts[x]++;
            }
        }
    }

    // A major border should span a substantial portion of the board.
    // Relative thresholds allow for uneven screenshot margins.
    const rowThreshold = Math.max(...rowCounts) * 0.65;
    const colThreshold = Math.max(...colCounts) * 0.65;

    function findBands(counts, threshold) {
        const bands = [];
        let start = -1;

        for (let i = 0; i <= counts.length; i++) {
            const qualifies = i < counts.length && counts[i] >= threshold;

            if (qualifies && start === -1) {
                start = i;
            } else if (!qualifies && start !== -1) {
                bands.push({
                    start,
                    end: i - 1,
                    center: (start + i - 1) / 2,
                    strength: Math.max(...counts.slice(start, i))
                });
                start = -1;
            }
        }

        return bands;
    }

    const horizontalBands = findBands(rowCounts, rowThreshold);
    const verticalBands = findBands(colCounts, colThreshold);

    console.log("Horizontal dark-blue bands:", horizontalBands);
    console.log("Vertical dark-blue bands:", verticalBands);

    if (horizontalBands.length < 4 || verticalBands.length < 4) {
        throw new Error(
            "Could not identify the four major board borders in each " +
            "direction. Check isDarkBlue() and the screenshot crop."
        );
    }

    // The outer border and the two 3x3 separators should produce
    // four major bands: outer edge, separator, separator, outer edge.
    const horizontal = horizontalBands.slice(0, 1).concat(
        horizontalBands.slice(-3, -1),
        horizontalBands.slice(-1)
    );

    const vertical = verticalBands.slice(0, 1).concat(
        verticalBands.slice(-3, -1),
        verticalBands.slice(-1)
    );

    if (horizontal.length !== 4 || vertical.length !== 4) {
        throw new Error("Unexpected major-border detection result.");
    }

    const yLines = horizontal.map(band => band.center);
    const xLines = vertical.map(band => band.center);

    // Calculate nine equal cell centers between each pair of major
    // lines, compensating for the wider 3x3 separators.
    const xCenters = [];
    const yCenters = [];

    for (let group = 0; group < 3; group++) {
        for (let cell = 0; cell < 3; cell++) {
            xCenters.push(
                xLines[group] +
                (xLines[group + 1] - xLines[group]) * (cell + 0.5) / 3
            );

            yCenters.push(
                yLines[group] +
                (yLines[group + 1] - yLines[group]) * (cell + 0.5) / 3
            );
        }
    }

    const bounds = {
        left: xLines[0],
        right: xLines[3],
        top: yLines[0],
        bottom: yLines[3],
        xCenters,
        yCenters,
        xLines,
        yLines
    };

    console.log("Detected board bounds:", {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom
    });

    return bounds;
}

function isIceColor(r, g, b) {
    const { h, s } = rgbToHsl(r, g, b);

    return (
        h >= 175 &&
        h <= 225 &&
        s >= 0.18 &&
        b >= 130 &&
        b - r >= 18 &&
        b >= g * 0.90
    );
}

async function detectIce(bounds) {
    const { data, info } = await sharp(CROP_FILE)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;

    if (channels < 3) {
        throw new Error("Expected an RGB screenshot.");
    }

    const lumAt = (px, py) => {
        const offset = (py * width + px) * channels;
        return (
            0.299 * data[offset] +
            0.587 * data[offset + 1] +
            0.114 * data[offset + 2]
        );
    };

    const ice = [];

    for (let row = 0; row < 9; row++) {
        for (let col = 0; col < 9; col++) {
            const colLeft = col === 0
                ? bounds.left
                : (bounds.xCenters[col - 1] + bounds.xCenters[col]) / 2;

            const colRight = col === 8
                ? bounds.right
                : (bounds.xCenters[col] + bounds.xCenters[col + 1]) / 2;

            const rowTop = row === 0
                ? bounds.top
                : (bounds.yCenters[row - 1] + bounds.yCenters[row]) / 2;

            const rowBottom = row === 8
                ? bounds.bottom
                : (bounds.yCenters[row] + bounds.yCenters[row + 1]) / 2;

            const cellWidth = colRight - colLeft;
            const cellHeight = rowBottom - rowTop;
            const padX = cellWidth * ICE_CELL_INSET_FRACTION;
            const padY = cellHeight * ICE_CELL_INSET_FRACTION;

            // Flanking offset scales with cell size so it spans past thin cracks.
            const radius = Math.max(
                2,
                Math.round(Math.min(cellWidth, cellHeight) * 0.05)
            );

            const xStart = Math.max(radius, Math.floor(colLeft + padX));
            const xEnd = Math.min(width - radius, Math.ceil(colRight - padX));
            const yStart = Math.max(radius, Math.floor(rowTop + padY));
            const yEnd = Math.min(height - radius, Math.ceil(rowBottom - padY));

            let sampleCount = 0;
            let iceColorCount = 0;
            let lumSum = 0;
            let blueSum = 0;
            let crackPixelCount = 0;
            let edgePixelCount = 0;

            for (let y = yStart; y < yEnd; y++) {
                for (let x = xStart; x < xEnd; x++) {
                    const offset = (y * width + x) * channels;
                    const r = data[offset];
                    const g = data[offset + 1];
                    const b = data[offset + 2];

                    const centerL = 0.299 * r + 0.587 * g + 0.114 * b;

                    sampleCount++;
                    lumSum += centerL;
                    blueSum += b;

                    if (isIceColor(r, g, b)) {
                        iceColorCount++;
                    }

                    // 1D Laplacian cancels linear lighting gradients and spikes on dark cracks.
                    const dipH =
                        (lumAt(x - radius, y) + lumAt(x + radius, y)) * 0.5 -
                        centerL;
                    const dipV =
                        (lumAt(x, y - radius) + lumAt(x, y + radius)) * 0.5 -
                        centerL;

                    if (Math.max(dipH, dipV) >= ICE_CRACK_DIP_THRESHOLD) {
                        crackPixelCount++;
                    }

                    const edgeMag = Math.max(
                        Math.abs(centerL - lumAt(x - 1, y)),
                        Math.abs(centerL - lumAt(x, y - 1))
                    );

                    if (edgeMag >= ICE_EDGE_DIFF_THRESHOLD) {
                        edgePixelCount++;
                    }
                }
            }

            if (sampleCount === 0) continue;

            const iceFraction = iceColorCount / sampleCount;
            if (iceFraction < ICE_MIN_PIXEL_FRACTION) continue;

            const crackFraction = crackPixelCount / sampleCount;
            const edgeFraction = edgePixelCount / sampleCount;
            const meanLuminance = lumSum / sampleCount;
            const meanBlue = blueSum / sampleCount;

            let health;
            if (crackFraction <= ICE_HP_3_MAX_CRACK) {
                health = 3;
            } else if (crackFraction <= ICE_HP_2_MAX_CRACK) {
                health = 2;
            } else {
                health = 1;
            }

            ice.push({
                index: row * 9 + col,
                row,
                col,
                meanLuminance,
                meanBlue,
                crackFraction,
                edgeFraction,
                iceFraction,
                health
            });
        }
    }

    if (ice.length === 0) {
        console.log(
            "No ice detected. You may need to tune the ice color thresholds."
        );
        return ice;
    }

    console.log("\nDetected ice blocks (by board position):");
    for (const block of ice) {
        console.log(
            `C${block.col + 1}R${block.row + 1}: ` +
            `${block.health} HP | ` +
            `crack=${(block.crackFraction * 100).toFixed(2)}% | ` +
            `edge=${(block.edgeFraction * 100).toFixed(2)}% | ` +
            `meanL=${block.meanLuminance.toFixed(1)} | ` +
            `meanB=${block.meanBlue.toFixed(1)} | ` +
            `ice=${(block.iceFraction * 100).toFixed(1)}%`
        );
    }

    const sorted = [...ice].sort((a, b) => a.crackFraction - b.crackFraction);
    console.log("\nSorted by crack% (for threshold tuning):");
    console.log(
        sorted
            .map(
                b =>
                    `C${b.col + 1}R${b.row + 1}(${b.health}HP)=` +
                    `${(b.crackFraction * 100).toFixed(2)}%`
            )
            .join(" | ")
    );

    console.log(
        `\nDetected ${ice.length} ice blocks. Active cutoffs: ` +
        `3HP <= ${(ICE_HP_3_MAX_CRACK * 100).toFixed(1)}%, ` +
        `2HP <= ${(ICE_HP_2_MAX_CRACK * 100).toFixed(1)}%, ` +
        `1HP > ${(ICE_HP_2_MAX_CRACK * 100).toFixed(1)}%`
    );

    return ice;
}

const OCCUPIED_CELL_INSET_FRACTION = 0.20;
const OCCUPIED_DARK_LUM_THRESHOLD = 120;
const OCCUPIED_MIN_DARK_FRACTION = 0.02;

async function detectOccupiedNonIceCells(bounds, ice) {
    const { data, info } = await sharp(CROP_FILE)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;
    const iceSet = new Set(ice.map(block => block.index));
    const occupied = [];

    for (let row = 0; row < 9; row++) {
        for (let col = 0; col < 9; col++) {
            const index = row * 9 + col;
            if (iceSet.has(index)) continue;

            const colLeft = col === 0
                ? bounds.left
                : (bounds.xCenters[col - 1] + bounds.xCenters[col]) / 2;
            const colRight = col === 8
                ? bounds.right
                : (bounds.xCenters[col] + bounds.xCenters[col + 1]) / 2;
            const rowTop = row === 0
                ? bounds.top
                : (bounds.yCenters[row - 1] + bounds.yCenters[row]) / 2;
            const rowBottom = row === 8
                ? bounds.bottom
                : (bounds.yCenters[row] + bounds.yCenters[row + 1]) / 2;

            const cellWidth = colRight - colLeft;
            const cellHeight = rowBottom - rowTop;
            const padX = cellWidth * OCCUPIED_CELL_INSET_FRACTION;
            const padY = cellHeight * OCCUPIED_CELL_INSET_FRACTION;

            const xStart = Math.max(0, Math.floor(colLeft + padX));
            const xEnd = Math.min(width, Math.ceil(colRight - padX));
            const yStart = Math.max(0, Math.floor(rowTop + padY));
            const yEnd = Math.min(height, Math.ceil(rowBottom - padY));

            let sampleCount = 0;
            let darkCount = 0;

            for (let y = yStart; y < yEnd; y++) {
                for (let x = xStart; x < xEnd; x++) {
                    const offset = (y * width + x) * channels;
                    const lum =
                        0.299 * data[offset] +
                        0.587 * data[offset + 1] +
                        0.114 * data[offset + 2];

                    sampleCount++;
                    if (lum < OCCUPIED_DARK_LUM_THRESHOLD) {
                        darkCount++;
                    }
                }
            }

            if (sampleCount === 0) continue;

            const darkFraction = darkCount / sampleCount;
            if (darkFraction >= OCCUPIED_MIN_DARK_FRACTION) {
                occupied.push({ index, row, col, darkFraction });
            }
        }
    }

    return occupied;
}

// ---------- MOVE OPTIMIZATION ----------

function getAffectedIce(moveIndex, ice, healthByIndex) {
    const row = Math.floor(moveIndex / 9);
    const col = moveIndex % 9;
    const affected = [];

    for (const block of ice) {
        if (
            (block.row === row || block.col === col) &&
            healthByIndex[block.index] > 0
        ) {
            affected.push(block);
        }
    }

    return affected;
}

function planIceMoves(original, solution, ice, maxMoves, extraBlocked = new Set()) {
    const healthByIndex = new Array(81).fill(0);

    for (const block of ice) {
        healthByIndex[block.index] = block.health;
    }

    // Only empty cells can be filled. Their correct values come from
    // the solved Sudoku board, so every proposed move is a valid digit.
    const remainingMoves = [];

    for (let index = 0; index < 81; index++) {
        if (original[index] !== 0 || extraBlocked.has(index)) continue;

        remainingMoves.push({
            index,
            digit: solution[index]
        });
    }

    const plan = [];

    for (let moveNumber = 0; moveNumber < maxMoves; moveNumber++) {
        const remainingIceCount = ice.reduce(
            (count, block) => count + (healthByIndex[block.index] > 0 ? 1 : 0),
            0
        );

        if (remainingIceCount === 0) break;

        let bestMove = null;
        let bestScore = -Infinity;

        for (const move of remainingMoves) {
            if (healthByIndex[move.index] > 0) continue;

            const affected = getAffectedIce(
                move.index,
                ice,
                healthByIndex
            );

            let damage = 0;
            let destroyed = 0;
            let hpSum = 0;

            for (const block of affected) {
                const hp = healthByIndex[block.index];
                damage++;
                hpSum += hp;

                if (hp === 1) {
                    destroyed++;
                }
            }

            if (damage === 0) continue;

            const score = damage * 10000 + hpSum * 100 + destroyed;

            if (score > bestScore) {
                bestScore = score;
                bestMove = {
                    ...move,
                    row: Math.floor(move.index / 9),
                    col: move.index % 9,
                    damage,
                    destroyed,
                    affected: affected.map(block => block.index)
                };
            }
        }

        if (!bestMove) break;

        bestMove.impacts = bestMove.affected.map(index => {
            const before = healthByIndex[index];
            const after = Math.max(0, before - 1);
            healthByIndex[index] = after;

            return {
                row: Math.floor(index / 9),
                col: index % 9,
                before,
                after
            };
        });

        const chosenIndex = remainingMoves.findIndex(
            move => move.index === bestMove.index
        );

        remainingMoves.splice(chosenIndex, 1);
        plan.push(bestMove);
    }

    const iceLeft = ice.filter(block => healthByIndex[block.index] > 0).length;
    if (iceLeft > 0) {
        if (plan.length >= maxMoves) {
            console.warn(
                `Warning: reached MAX_MOVES (${maxMoves}) with ${iceLeft} ice block(s) still remaining.`
            );
        } else {
            console.warn(
                `Warning: no unblocked empty cell can hit the remaining ${iceLeft} ice block(s).`
            );
        }
    }

    return { plan, healthByIndex };
}

function isSafeAfterMove(
    targetBlocks,
    healthByIndex,
    usedSet,
    moveIndex,
    candidateCells
) {
    const mRow = Math.floor(moveIndex / 9);
    const mCol = moveIndex % 9;
    const projectedHp = new Map();

    for (const block of targetBlocks) {
        const hitsBlock = block.row === mRow || block.col === mCol;
        const nextHp = healthByIndex[block.index] - (hitsBlock ? 1 : 0);

        // Do not destroy any target block before the finishing move.
        if (nextHp < 1) return false;

        projectedHp.set(block.index, nextHp);
    }

    // Ensure every target block still needing setup hits has enough
    // unused cells left that won't break another 1-HP target block.
    for (const block of targetBlocks) {
        const need = projectedHp.get(block.index) - 1;
        if (need <= 0) continue;

        let safeCount = 0;

        for (const cell of candidateCells) {
            if (cell === moveIndex || usedSet.has(cell)) continue;

            const cRow = Math.floor(cell / 9);
            const cCol = cell % 9;
            if (cRow !== block.row && cCol !== block.col) continue;

            const breaksOther = targetBlocks.some(
                other =>
                    (other.row === cRow || other.col === cCol) &&
                    projectedHp.get(other.index) <= 1
            );

            if (!breaksOther) safeCount++;
        }

        if (safeCount < need) return false;
    }

    return true;
}

function planSetupForTarget(
    targetCell,
    targetBlocks,
    original,
    solution,
    ice,
    maxSetupMoves,
    extraBlocked = new Set()
) {
    if (maxSetupMoves < 0) return null;

    const targetSet = new Set(targetBlocks.map(block => block.index));
    const blocked = new Set([...ice.map(block => block.index), ...extraBlocked]);

    const healthByIndex = new Array(81).fill(0);
    for (const block of ice) {
        healthByIndex[block.index] = block.health;
    }

    // Only empty, unblocked cells (other than targetCell) that hit at
    // least one of the 4 target blocks are useful setup moves.
    const candidateCells = [];
    for (let i = 0; i < 81; i++) {
        if (original[i] !== 0 || blocked.has(i) || i === targetCell) continue;

        const r = Math.floor(i / 9);
        const c = i % 9;

        if (targetBlocks.some(block => block.row === r || block.col === c)) {
            candidateCells.push(i);
        }
    }

    const usedSet = new Set();
    const setupMoves = [];
    let totalNonTargetDestroyed = 0;

    while (targetBlocks.some(block => healthByIndex[block.index] > 1)) {
        if (setupMoves.length >= maxSetupMoves) return null;

        let bestCell = -1;
        let bestScore = -Infinity;

        for (const cell of candidateCells) {
            if (usedSet.has(cell)) continue;
            if (
                !isSafeAfterMove(
                    targetBlocks,
                    healthByIndex,
                    usedSet,
                    cell,
                    candidateCells
                )
            ) {
                continue;
            }

            const hitIce = getAffectedIce(cell, ice, healthByIndex);
            let targetHits = 0;
            let nonTargetDamaged = 0;
            let nonTargetDestroyed = 0;

            for (const block of hitIce) {
                if (targetSet.has(block.index)) {
                    targetHits++;
                } else {
                    nonTargetDamaged++;
                    if (healthByIndex[block.index] === 1) {
                        nonTargetDestroyed++;
                    }
                }
            }

            // Maximize progress on the 4 target blocks while minimizing
            // collateral breaks on other ice blocks.
            const score =
                targetHits * 100 -
                nonTargetDestroyed * 50 -
                nonTargetDamaged * 2;

            if (score > bestScore) {
                bestScore = score;
                bestCell = cell;
            }
        }

        if (bestCell === -1) return null;

        const hitIce = getAffectedIce(bestCell, ice, healthByIndex);
        let destroyed = 0;

        const impacts = hitIce.map(block => {
            const before = healthByIndex[block.index];
            const after = Math.max(0, before - 1);

            if (before === 1) {
                destroyed++;
                if (!targetSet.has(block.index)) {
                    totalNonTargetDestroyed++;
                }
            }

            healthByIndex[block.index] = after;

            return {
                row: block.row,
                col: block.col,
                before,
                after
            };
        });

        usedSet.add(bestCell);
        setupMoves.push({
            index: bestCell,
            row: Math.floor(bestCell / 9),
            col: bestCell % 9,
            digit: solution[bestCell],
            damage: hitIce.length,
            destroyed,
            affected: hitIce.map(block => block.index),
            impacts,
            isFinish: false
        });
    }

    const finishHits = getAffectedIce(targetCell, ice, healthByIndex);
    let finishDestroyed = 0;

    const finishImpacts = finishHits.map(block => {
        const before = healthByIndex[block.index];
        const after = Math.max(0, before - 1);

        if (before === 1) finishDestroyed++;
        healthByIndex[block.index] = after;

        return {
            row: block.row,
            col: block.col,
            before,
            after
        };
    });

    if (finishDestroyed < 4) return null;

    const finishMove = {
        index: targetCell,
        row: Math.floor(targetCell / 9),
        col: targetCell % 9,
        digit: solution[targetCell],
        damage: finishHits.length,
        destroyed: finishDestroyed,
        affected: finishHits.map(block => block.index),
        impacts: finishImpacts,
        isFinish: true
    };

    return {
        plan: [...setupMoves, finishMove],
        targetMove: finishMove,
        targetBlocks,
        healthByIndex,
        nonTargetDestroyed: totalNonTargetDestroyed,
        totalMoves: setupMoves.length + 1
    };
}

function getFourBlockCombinations(hits) {
    const combos = [];

    for (let a = 0; a < hits.length - 3; a++) {
        for (let b = a + 1; b < hits.length - 2; b++) {
            for (let c = b + 1; c < hits.length - 1; c++) {
                for (let d = c + 1; d < hits.length; d++) {
                    combos.push([hits[a], hits[b], hits[c], hits[d]]);
                }
            }
        }
    }

    combos.sort((left, right) => {
        const leftSum = left.reduce((sum, blk) => sum + blk.health, 0);
        const rightSum = right.reduce((sum, blk) => sum + blk.health, 0);
        return leftSum - rightSum;
    });

    return combos;
}

function planQuadBreakMoves(original, solution, ice, maxMoves, extraBlocked = new Set()) {
    if (ice.length < 4) {
        throw new Error(
            `Cannot break 4 ice blocks in one move: only ${ice.length} ice block(s) detected.`
        );
    }

    const blocked = new Set([...ice.map(block => block.index), ...extraBlocked]);
    let bestResult = null;

    for (let targetCell = 0; targetCell < 81; targetCell++) {
        if (original[targetCell] !== 0 || blocked.has(targetCell)) continue;

        const tRow = Math.floor(targetCell / 9);
        const tCol = targetCell % 9;
        const hits = ice.filter(
            block => block.row === tRow || block.col === tCol
        );

        if (hits.length < 4) continue;

        for (const targetBlocks of getFourBlockCombinations(hits)) {
            const candidate = planSetupForTarget(
                targetCell,
                targetBlocks,
                original,
                solution,
                ice,
                maxMoves - 1,
                extraBlocked
            );

            if (!candidate) continue;

            if (!bestResult) {
                bestResult = candidate;
                continue;
            }

            const isBetter =
                candidate.totalMoves < bestResult.totalMoves ||
                (candidate.totalMoves === bestResult.totalMoves &&
                    candidate.targetMove.destroyed === 4 &&
                    bestResult.targetMove.destroyed !== 4) ||
                (candidate.totalMoves === bestResult.totalMoves &&
                    candidate.targetMove.destroyed ===
                        bestResult.targetMove.destroyed &&
                    candidate.nonTargetDestroyed <
                        bestResult.nonTargetDestroyed);

            if (isBetter) {
                bestResult = candidate;
            }
        }
    }

    if (!bestResult) {
        throw new Error(
            "No valid move sequence found to break 4 ice blocks in a single move " +
            `within MAX_MOVES (${maxMoves}).`
        );
    }

    return bestResult;
}

// ---------- ENTER SELECTED MOVES ----------

async function verifyCellStateAfterMove(move, boardRect, calibration, signal) {
    if (signal?.aborted) return { status: "aborted", cell: null, screen: null };
    if (calibration) await assertGameWindowOpen(calibration);

    const screen = await captureScreenBuffer();
    const boardCheck = await isBoardVisible(screen, boardRect);
    if (!boardCheck.visible) {
        return { status: "board_gone", cell: null, screen };
    }

    const res = await inspectCells(screen, boardRect, [move.index]);
    const cell = res.cells[0] || null;
    if (!cell) {
        return { status: "unknown", cell: null, screen };
    }
    if (cell.isMistake) {
        return { status: "mistake", cell, screen };
    }
    if (cell.isEmpty) {
        return { status: "empty", cell, screen };
    }
    return { status: "ok", cell, screen };
}

async function clearCellDigit(row, col, { boardRect, delays, signal }) {
    const { x, y } = getCellCoords(row, col, boardRect);

    const clicked = await clickScreenPoint(x, y, {
        moveDelayMs: delays.moveDelayMs ?? 50,
        clickHoldMs: delays.clickHoldMs ?? 50,
        signal
    });
    if (!clicked || signal?.aborted) return false;

    await sleep(delays.clickToTypeDelayMs ?? 160, signal);
    if (signal?.aborted) return false;

    return pressKey("backspace", {
        keyPressDelayMs: delays.keyPressDelayMs ?? 110,
        afterDelayMs: 120,
        signal
    });
}

async function enterAndVerifyMove({
    move,
    boardRect,
    calibration,
    delays,
    signal,
    delayedFlushWaitMs = 600,
    maxRetries = 2
}) {
    const label = `C${move.col + 1}R${move.row + 1}`;
    const fullCellDelayMs = Math.max(0, delays.cellDelayMs ?? 700);
    const initialSettleMs = Math.min(fullCellDelayMs, 260);
    const typingDelays = { ...delays, cellDelayMs: initialSettleMs };

    const typed = await typeDigitAtCell(
        move.row,
        move.col,
        move.digit,
        { ...typingDelays, boardRect, signal }
    );
    if (!typed || signal?.aborted) {
        return { status: signal?.aborted ? "aborted" : "failed" };
    }

    let verifyStart = Date.now();
    let check = await verifyCellStateAfterMove(move, boardRect, calibration, signal);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (check.status === "aborted" || signal?.aborted) {
            return { status: "aborted" };
        }
        if (check.status === "ok" || check.status === "board_gone" || check.status === "unknown") {
            break;
        }

        if (check.status === "empty") {
            // Wait before re-typing so a buffered keystroke lands in this cell instead of shifting.
            console.log(
                `  ${label} still empty after typing ${move.digit}; waiting ${delayedFlushWaitMs}ms before retry ${attempt}/${maxRetries}...`
            );
            await sleep(delayedFlushWaitMs, signal);
            if (signal?.aborted) return { status: "aborted" };

            check = await verifyCellStateAfterMove(move, boardRect, calibration, signal);
            if (check.status === "ok" || check.status === "board_gone") {
                break;
            }
            if (check.status === "empty") {
                const retried = await typeDigitAtCell(
                    move.row,
                    move.col,
                    move.digit,
                    { ...typingDelays, boardRect, signal }
                );
                if (!retried || signal?.aborted) return { status: "aborted" };
                verifyStart = Date.now();
                check = await verifyCellStateAfterMove(move, boardRect, calibration, signal);
                continue;
            }
        }

        if (check.status === "mistake") {
            console.warn(
                `  Warning: mistake tile at ${label} (medRGB=${check.cell.medRGB}, ` +
                `mistake=${(check.cell.mistakeFraction * 100).toFixed(1)}%). ` +
                `Clearing and retrying ${move.digit} (${attempt}/${maxRetries})...`
            );
            if (calibration) await assertGameWindowOpen(calibration);
            const cleared = await clearCellDigit(move.row, move.col, {
                boardRect,
                delays,
                signal
            });
            if (!cleared || signal?.aborted) return { status: "aborted" };

            const retried = await typeDigitAtCell(
                move.row,
                move.col,
                move.digit,
                { ...typingDelays, boardRect, signal }
            );
            if (!retried || signal?.aborted) return { status: "aborted" };
            verifyStart = Date.now();
            check = await verifyCellStateAfterMove(move, boardRect, calibration, signal);
        }
    }

    if (check.status === "mistake") {
        if (check.screen) {
            await saveDebugScreenshot(check.screen, DEBUG_UNEXPECTED_FILE);
        }
        throw new Error(
            `Cell ${label} still shows a mistake tile after clearing and re-typing ${move.digit} ` +
            `(medRGB=${check.cell.medRGB}). Stopping safely.`
        );
    }

    if (check.status !== "board_gone" && check.status !== "aborted") {
        const remainingDelayMs = Math.max(
            0,
            (fullCellDelayMs - initialSettleMs) - (Date.now() - verifyStart)
        );
        if (remainingDelayMs > 0) {
            await sleep(remainingDelayMs, signal);
        }
    }

    return { status: check.status };
}

async function enterMoves(moves, original, ice, options = {}) {
    const {
        signal: externalSignal = null,
        boardRect = null,
        calibration = null,
        focusDelayMs = 3000,
        focusMessage = `Focus the game window. Starting in ${focusDelayMs / 1000} seconds...`,
        delays = DELAYS,
        extraBlocked = new Set()
    } = options;

    if (!moves.length) {
        console.log("No useful ice-breaking moves were found.");
        return { entered: 0, aborted: Boolean(externalSignal?.aborted) };
    }

    const activeBoardRect = boardRect || calibration?.boardRect || BOARD;

    // Track live HP as moves are actually entered so cleared ice cells
    // become playable while still-iced cells remain protected.
    const healthByIndex = new Array(81).fill(0);
    for (const block of ice) {
        healthByIndex[block.index] = block.health;
    }

    const filled = new Set();
    const firstPlayableMove = moves.find(
        move =>
            healthByIndex[move.index] <= 0 &&
            original[move.index] === 0 &&
            !filled.has(move.index) &&
            !extraBlocked.has(move.index)
    ) || null;

    const shouldType = !DRY_RUN && AUTO_ENTER_MOVES;
    // Reuse daily-challenge.js Escape watcher when an external signal is supplied so
    // two raw-mode listeners do not compete on process.stdin.
    const watcher = shouldType && !externalSignal ? createExitWatcher(STOP_KEY) : null;
    const signal = externalSignal || watcher?.signal || null;

    let entered = 0;

    try {
        if (shouldType && firstPlayableMove && !signal?.aborted) {
            await focusBoard(focusDelayMs, focusMessage, signal, {
                boardRect: activeBoardRect,
                targetCell: firstPlayableMove
            });
        }

        for (const move of moves) {
            if (signal?.aborted) break;

            if (healthByIndex[move.index] > 0) {
                console.log(
                    `Skipping C${move.col + 1}R${move.row + 1}: ` +
                    `cell is still covered by ice (${healthByIndex[move.index]} HP).`
                );
                continue;
            }

            if (original[move.index] !== 0 || filled.has(move.index) || extraBlocked.has(move.index)) {
                continue;
            }

            console.log(
                `Move ${entered + 1}: place ${move.digit} at ` +
                `C${move.col + 1}R${move.row + 1}`
            );

            if (shouldType) {
                const outcome = await enterAndVerifyMove({
                    move,
                    boardRect: activeBoardRect,
                    calibration,
                    delays,
                    signal
                });

                if (outcome.status === "aborted" || signal?.aborted) break;

                if (outcome.status === "ok" || outcome.status === "board_gone" || outcome.status === "unknown") {
                    filled.add(move.index);
                    entered++;

                    for (const block of getAffectedIce(move.index, ice, healthByIndex)) {
                        healthByIndex[block.index] = Math.max(
                            0,
                            healthByIndex[block.index] - 1
                        );
                    }

                    if (outcome.status === "board_gone") {
                        break;
                    }
                } else {
                    console.warn(
                        `Warning: C${move.col + 1}R${move.row + 1} could not be verified (${outcome.status}); ` +
                        "leaving dependent ice HP unchanged."
                    );
                }
            } else {
                filled.add(move.index);
                entered++;

                for (const block of getAffectedIce(move.index, ice, healthByIndex)) {
                    healthByIndex[block.index] = Math.max(
                        0,
                        healthByIndex[block.index] - 1
                    );
                }
            }
        }
    } finally {
        watcher?.stop();
    }

    console.log(
        signal?.aborted
            ? `Stopped early after entering ${entered} digits.`
            : `Entered ${entered} digits.`
    );

    return { entered, aborted: Boolean(signal?.aborted) };
}

// ---------- STARTUP PROMPT ----------

async function promptIceMode() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    const ask = question =>
        new Promise(resolve => {
            rl.question(question, answer => resolve(answer.trim().toLowerCase()));
        });

    try {
        const mode = await ask(
            "Ice mode? [Enter = normal, n = solve only, a = achievement]: "
        );

        if (mode === "a") {
            const sub = await ask(
                "\nAchievement sequence:\n" +
                "  4 = Break 4 ice blocks in a single move\n" +
                "Choose [4]: "
            );

            if (sub !== "4") {
                throw new Error("Invalid achievement option. Use 4.");
            }

            console.log("Mode: achievement — break 4 ice blocks in a single move");
            return "a4";
        }

        if (!["", "n"].includes(mode)) {
            throw new Error("Invalid option. Use n, a, or press Enter.");
        }

        console.log(
            mode === "n"
                ? "Mode: solve only (no automatic input)"
                : "Mode: normal (maximize ice damage)"
        );

        return mode;
    } finally {
        rl.close();
    }
}

// ---------- MAIN ----------

function isRetryableScanError(err) {
    if (!err) return false;
    if (
        err.code === "INVALID_SCAN_VALUE" ||
        err.code === "INVALID_GIVENS" ||
        err.code === "UNSOLVABLE_SCAN"
    ) {
        return true;
    }

    const msg = String(err.message || "");
    return (
        /unexpected scan response/i.test(msg) ||
        /characters not recognized/i.test(msg)
    );
}

function saveScanFailureDebugImage() {
    try {
        if (fs.existsSync(CROP_FILE)) {
            fs.copyFileSync(CROP_FILE, DEBUG_UNEXPECTED_FILE);
            console.warn(`Saved failed board crop to ${DEBUG_UNEXPECTED_FILE}.`);
        }
    } catch (copyErr) {
        console.warn(`Could not save ${DEBUG_UNEXPECTED_FILE}: ${copyErr.message}`);
    }
}

function isRetryableScanError(err) {
    return Boolean(
        err &&
        (err.code === "INVALID_SCAN_VALUE" ||
            err.code === "UNEXPECTED_SCAN_RESPONSE" ||
            err.code === "INVALID_GIVENS" ||
            err.code === "UNSOLVABLE_SCAN")
    );
}

function saveScanFailureDebugImage() {
    try {
        if (fs.existsSync(CROP_FILE)) {
            fs.copyFileSync(CROP_FILE, DEBUG_UNEXPECTED_FILE);
            console.warn(`Saved failed board crop to ${DEBUG_UNEXPECTED_FILE}.`);
        }
    } catch (copyErr) {
        console.warn(`Could not save ${DEBUG_UNEXPECTED_FILE}: ${copyErr.message}`);
    }
}

function buildIceRetryImages() {
    return ICE_RETRY_PROFILES.map(profile => {
        if (profile.raw) {
            return { file: CROP_FILE, label: profile.label };
        }
        return {
            file: CONTRAST_FILE,
            label: profile.label,
            prepare: () =>
                createContrastImage({
                    inputFile: CROP_FILE,
                    outputFile: CONTRAST_FILE,
                    multiplier: profile.multiplier,
                    offset: profile.offset
                })
        };
    });
}

async function solveAndPlanIce(mode) {
    let bounds = null;
    let ice = [];
    let original = null;
    let solution = null;
    const maxRecaptures = 1;

    for (let captureAttempt = 1; captureAttempt <= maxRecaptures + 1; captureAttempt++) {
        await captureBoard(CROP_FILE);
        await createContrastImage({
            inputFile: CROP_FILE,
            outputFile: CONTRAST_FILE,
            multiplier: CONTRAST_MULTIPLIER,
            offset: CONTRAST_OFFSET
        });

        bounds = await detectBoardBounds();
        ice = await detectIce(bounds);

        if (ice.length === 0) {
            saveScanFailureDebugImage();
            throw new Error(
                "No ice blocks detected. Adjust isIceColor() and " +
                "ICE_MIN_PIXEL_FRACTION for your game's colors."
            );
        }

        if (mode === "a4" && ice.length < 4) {
            throw new Error(
                `Cannot break 4 ice blocks in one move: only ${ice.length} ice block(s) detected.`
            );
        }

        try {
            original = await withSudokuPage(
                SUDOKU_URL,
                CONTRAST_FILE,
                page => scanBoard(page, CONTRAST_FILE, SCAN_PATH, {
                    logGrid: true,
                    retryImages: buildIceRetryImages()
                    // Optional escape hatch ONLY if an actual blue ice tile repeatedly scans as "O"/"0":
                    // allowZeroAtIndices: ice.map(block => block.index)
                }),
                { uploadWaitMs: 1000 }
            );

            try {
                validateGivens(original);
            } catch (validationErr) {
                validationErr.code = validationErr.code || "INVALID_GIVENS";
                throw validationErr;
            }

            const candidateSolution = [...original];
            if (!solve(candidateSolution)) {
                const unsolvableErr = new Error(
                    "No Sudoku solution found. Check the crop and scan results."
                );
                unsolvableErr.code = "UNSOLVABLE_SCAN";
                throw unsolvableErr;
            }

            solution = candidateSolution;
            break;
        } catch (err) {
            if (!isRetryableScanError(err) || captureAttempt > maxRecaptures) {
                saveScanFailureDebugImage();
                throw err;
            }
            console.warn(
                `\nRe-capturing board (${captureAttempt}/${maxRecaptures}) after scan failure: ${err.message}`
            );
            await sleep(700);
        }
    }

    const occupiedNonIce = await detectOccupiedNonIceCells(bounds, ice);
    const missedGivens = occupiedNonIce.filter(cell => original[cell.index] === 0);
    const extraBlocked = new Set(missedGivens.map(cell => cell.index));

    if (missedGivens.length > 0) {
        const desc = missedGivens
            .map(c => `C${c.col + 1}R${c.row + 1} (dark=${(c.darkFraction * 100).toFixed(1)}%)`)
            .join(", ");
        console.warn(
            `\nWarning: ${missedGivens.length} non-ice cell(s) appear occupied in ${CROP_FILE} ` +
            `but scanned as empty/O: ${desc}. Excluding from playable moves.`
        );
    }

    printBoard(solution, "Solved Sudoku:");

    const result = mode === "a4"
        ? planQuadBreakMoves(original, solution, ice, MAX_MOVES, extraBlocked)
        : planIceMoves(original, solution, ice, MAX_MOVES, extraBlocked);

    const { plan, healthByIndex } = result;

    if (mode === "a4") {
        const targets = result.targetBlocks
            .map(b => `C${b.col + 1}R${b.row + 1}(${b.health}HP)`)
            .join(", ");
        console.log(
            `\nQuad-break target: C${result.targetMove.col + 1}R${result.targetMove.row + 1} ` +
            `(destroys ${result.targetMove.destroyed} block(s); targets: ${targets})`
        );
    }

    console.log(
        mode === "a4"
            ? "\nPlanned quad-break move sequence:"
            : "\nRecommended ice-breaking moves:"
    );

    if (plan.length > 0) {
        for (let i = 0; i < plan.length; i++) {
            const move = plan[i];
            const tag = move.isFinish ? " [QUAD BREAK]" : "";
            const impactText = move.impacts
                ? " -> " + move.impacts
                      .map(impact => `C${impact.col + 1}R${impact.row + 1}: ${impact.before}->${impact.after}`)
                      .join(", ")
                : "";

            console.log(
                `${i + 1}. Place ${move.digit} at ` +
                `column ${move.col + 1}, row ${move.row + 1}; ` +
                `hits ${move.damage} ice block(s), ` +
                `destroys ${move.destroyed} immediately.${tag}${impactText}`
            );
        }

        console.log("\nEstimated ice remaining after planned moves:");

        for (const block of ice) {
            const remaining = healthByIndex[block.index];

            console.log(
                `C${block.col + 1}R${block.row + 1}: ` +
                `${block.health} -> ${remaining} HP`
            );
        }
    }

    return { original, solution, ice, result, plan, extraBlocked };
}

async function runDailyIceBreaker({
    signal = null,
    calibration = null,
    timing = null,
    boardRect = null
} = {}) {
    if (signal?.aborted) return { queue: [], solution: null, aborted: true };

    const { original, solution, ice, plan, extraBlocked } = await solveAndPlanIce("");
    if (signal?.aborted) return { queue: [], solution: null, aborted: true };

    if (plan.length === 0) {
        throw new Error("No remaining ice can be hit from an empty cell.");
    }

    if (!AUTO_ENTER_MOVES) {
        throw new Error("AUTO_ENTER_MOVES is false in ice.js; cannot enter Daily Challenge moves.");
    }

    console.log("\nChrome is closed. Preparing to enter Daily Ice Breaker moves...");
    await sleep(timing?.afterBrowserCloseMs ?? 300, signal);
    if (signal?.aborted) return { queue: [], solution: null, aborted: true };

    if (calibration) {
        await assertGameWindowOpen(calibration);
    }

    const entry = await enterMoves(plan, original, ice, {
        signal,
        boardRect: boardRect || calibration?.boardRect || null,
        focusDelayMs: 300,
        focusMessage: "Preparing to enter Ice Breaker moves...",
        delays: DELAYS,
        extraBlocked
    });

    const queue = plan.map(move => ({
        index: move.index,
        row: move.row,
        col: move.col,
        digit: move.digit
    }));

    return {
        queue,
        solution,
        aborted: Boolean(entry?.aborted || signal?.aborted)
    };
}

async function main() {
    const mode = await promptIceMode();
    const { original, ice, plan, extraBlocked } = await solveAndPlanIce(mode);

    if (plan.length === 0) {
        console.log("No remaining ice can be hit from an empty cell.");
        return;
    }

    if (mode === "n") {
        console.log("\nSolve-only mode selected. No numbers were entered.");
        return;
    }

    if (!AUTO_ENTER_MOVES) {
        console.log(
            "\nAUTO_ENTER_MOVES is false. No numbers were entered."
        );
        return;
    }

    const shouldEnter = await promptShouldEnter();

    if (!shouldEnter) {
        console.log("Skipped automatic entry. No numbers were entered.");
        return;
    }

    console.log("\nChrome is closed. Preparing to enter planned moves...");
    await enterMoves(plan, original, ice, { extraBlocked });
}

if (require.main === module) {
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = {
    DELAYS,
    runDailyIceBreaker
};