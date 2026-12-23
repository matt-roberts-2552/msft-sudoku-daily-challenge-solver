const fs = require("fs");
const path = require("path");

const STATS_FILE = path.join(__dirname, "..", "farm-stats.json");

const INTERVAL_KEYS = [
    "initialBoardCheckMs",
    "solveMs",
    "postCloseCheckMs",
    "entryMs",
    "completionWaitMs",
    "repairMs",
    "completionSettleMs",
    "completionRecheckMs",
    "playAgainClickAndSkipMs",
    "nextBoardWaitMs",
    "nextBoardSettleMs",
    "resetToNextStartMs"
];

const INTERVAL_LABELS = {
    initialBoardCheckMs: "Initial board check",
    solveMs: "Solve puzzle (browser)",
    postCloseCheckMs: "Post-close wait & check",
    entryMs: "Enter solution",
    completionWaitMs: "Completion wait (incl. skip)",
    repairMs: "  └─ Repair subset",
    completionSettleMs: "Completion settle",
    completionRecheckMs: "Completion re-check",
    playAgainClickAndSkipMs: "Play Again click + skip",
    nextBoardWaitMs: "Wait for new board",
    nextBoardSettleMs: "New board settle + gap",
    resetToNextStartMs: "Total reset to next start"
};

function roundMs(value) {
    return typeof value === "number" && Number.isFinite(value)
        ? Math.round(value)
        : null;
}

function avg(values) {
    const nums = values.filter(v => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    const sum = nums.reduce((acc, v) => acc + v, 0);
    return Math.round(sum / nums.length);
}

function avgFloat(values, decimals = 2) {
    const nums = values.filter(v => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    const sum = nums.reduce((acc, v) => acc + v, 0);
    const factor = 10 ** decimals;
    return Math.round((sum / nums.length) * factor) / factor;
}

function stripCommentKeys(obj) {
    if (!obj || typeof obj !== "object") return {};
    const clean = {};
    for (const [key, value] of Object.entries(obj)) {
        if (!key.startsWith("_")) {
            clean[key] = value;
        }
    }
    return clean;
}

function makeBucketKey(gameName, targetCount) {
    return `${gameName}:${targetCount}`;
}

function createRepairTracker() {
    return {
        repairRounds: 0,
        repairMs: 0,
        totalRepairEntries: 0,
        missedByIndex: new Map()
    };
}

function createRunStats({
    gameName,
    mode,
    targetCount,
    skipAnimations,
    timingConfig,
    entryDelays
}) {
    const now = Date.now();
    return {
        runId: new Date(now).toISOString(),
        _startedMs: now,
        gameName,
        mode,
        targetCount,
        skipAnimations: Boolean(skipAnimations),
        timingConfig: stripCommentKeys(timingConfig),
        entryDelays: stripCommentKeys(entryDelays),
        games: []
    };
}

function createGameStats(gameNumber, startedMs) {
    const intervalsMs = {};
    for (const key of INTERVAL_KEYS) {
        intervalsMs[key] = null;
    }

    return {
        game: gameNumber,
        _startedMs: startedMs,
        startedAt: new Date(startedMs).toISOString(),
        endedAt: null,
        completed: false,
        hasNextPuzzleStart: false,
        puzzleTotalMs: null,
        solveToCompleteMs: null,
        solveAttempts: 0,
        cellsToEnter: 0,
        cellsEntered: 0,
        completedEarly: false,
        intervalsMs,
        repairRounds: 0,
        missedCells: []
    };
}

function loadStatsData() {
    if (!fs.existsSync(STATS_FILE)) {
        return { version: 1, runs: [], runningAverages: {} };
    }

    try {
        const parsed = JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
        if (!parsed || !Array.isArray(parsed.runs)) {
            throw new Error("Invalid farm-stats.json schema (missing runs array).");
        }
        return parsed;
    } catch (err) {
        const backupFile = path.join(
            __dirname,
            "..",
            `farm-stats.corrupt-${Date.now()}.json`
        );
        try {
            fs.renameSync(STATS_FILE, backupFile);
            console.warn(
                `Warning: could not parse farm-stats.json (${err.message}). ` +
                `Backed it up to ${path.basename(backupFile)} and started fresh.`
            );
        } catch (renameErr) {
            console.warn(
                `Warning: could not parse farm-stats.json (${err.message}) ` +
                `or back it up (${renameErr.message}). Starting fresh.`
            );
        }
        return { version: 1, runs: [], runningAverages: {} };
    }
}

function computeBucketAverages(groupRuns) {
    const completedRuns = groupRuns.filter(r => r.completed);
    const partialRuns = groupRuns.length - completedRuns.length;

    const avgIntervalMs = {};
    for (const key of INTERVAL_KEYS) {
        avgIntervalMs[key] = avg(
            completedRuns.map(r => r.intervalAveragesMs?.[key])
        );
    }

    return {
        gameName: groupRuns[0]?.gameName || "",
        targetCount: groupRuns[0]?.targetCount || 0,
        completedRuns: completedRuns.length,
        partialRuns,
        avgRunDurationMs: avg(completedRuns.map(r => r.runDurationMs)),
        avgPuzzleTotalMs: avg(completedRuns.map(r => r.avgPuzzleTotalMs)),
        avgFullCycleMs: avg(completedRuns.map(r => r.avgFullCycleMs)),
        avgSolveToCompleteMs: avg(completedRuns.map(r => r.avgSolveToCompleteMs)),
        avgMissedCellsPerRun: avgFloat(
            completedRuns.map(r => r.missedCellSummary?.totalMissedCells),
            2
        ),
        avgRepairEntriesPerRun: avgFloat(
            completedRuns.map(r => r.missedCellSummary?.totalRepairEntries),
            2
        ),
        avgIntervalMs
    };
}

function rebuildRunningAverages(runs) {
    const groups = new Map();
    for (const run of runs) {
        const key = makeBucketKey(run.gameName, run.targetCount);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(run);
    }

    const runningAverages = {};
    for (const [key, groupRuns] of groups.entries()) {
        runningAverages[key] = computeBucketAverages(groupRuns);
    }
    return runningAverages;
}

function finalizeRunRecord(runStats, { completedCount, stopReason, errorMessage = null }) {
    const endedMs = Date.now();
    const cleanGames = runStats.games.map(g => {
        const cleanIntervals = {};
        for (const key of INTERVAL_KEYS) {
            cleanIntervals[key] = roundMs(g.intervalsMs?.[key]);
        }

        const puzzleTotalMs = roundMs(
            g.puzzleTotalMs !== null ? g.puzzleTotalMs : endedMs - g._startedMs
        );
        const endedAt = g.endedAt || new Date(endedMs).toISOString();

        return {
            game: g.game,
            startedAt: g.startedAt,
            endedAt,
            completed: Boolean(g.completed),
            hasNextPuzzleStart: Boolean(g.hasNextPuzzleStart),
            puzzleTotalMs,
            solveToCompleteMs: roundMs(g.solveToCompleteMs),
            solveAttempts: g.solveAttempts || 0,
            cellsToEnter: g.cellsToEnter || 0,
            cellsEntered: g.cellsEntered || 0,
            completedEarly: Boolean(g.completedEarly),
            intervalsMs: cleanIntervals,
            repairRounds: g.repairRounds || 0,
            missedCells: Array.isArray(g.missedCells) ? g.missedCells : []
        };
    });

    const completedGames = cleanGames.filter(g => g.completed);
    const fullCycleGames = completedGames.filter(g => g.hasNextPuzzleStart);

    const intervalAveragesMs = {};
    for (const key of INTERVAL_KEYS) {
        intervalAveragesMs[key] = avg(completedGames.map(g => g.intervalsMs[key]));
    }

    const gamesWithMisses = cleanGames.filter(g => g.missedCells.length > 0).length;
    const totalMissedCells = cleanGames.reduce((sum, g) => sum + g.missedCells.length, 0);
    const totalRepairPasses = cleanGames.reduce((sum, g) => sum + g.repairRounds, 0);
    const totalRepairEntries = cleanGames.reduce(
        (sum, g) =>
            sum + g.missedCells.reduce((s, c) => s + (c.repairAttempts || 0), 0),
        0
    );

    const isCompletedRun =
        completedCount >= runStats.targetCount && stopReason === "completed";

    return {
        runId: runStats.runId,
        gameName: runStats.gameName,
        mode: runStats.mode,
        targetCount: runStats.targetCount,
        completedCount,
        completed: isCompletedRun,
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
        skipAnimations: runStats.skipAnimations,
        timingConfig: runStats.timingConfig,
        entryDelays: runStats.entryDelays,
        runDurationMs: roundMs(endedMs - runStats._startedMs),
        avgPuzzleTotalMs: avg(completedGames.map(g => g.puzzleTotalMs)),
        avgFullCycleMs: avg(fullCycleGames.map(g => g.puzzleTotalMs)),
        avgSolveToCompleteMs: avg(completedGames.map(g => g.solveToCompleteMs)),
        intervalAveragesMs,
        missedCellSummary: {
            gamesWithMisses,
            totalMissedCells,
            totalRepairPasses,
            totalRepairEntries
        },
        games: cleanGames
    };
}

function recordFarmRun(runStats, status) {
    const data = loadStatsData();
    const record = finalizeRunRecord(runStats, status);
    const bucketKey = makeBucketKey(record.gameName, record.targetCount);

    const priorGroup = data.runs.filter(
        r => makeBucketKey(r.gameName, r.targetCount) === bucketKey
    );
    const priorBucket = priorGroup.length > 0
        ? computeBucketAverages(priorGroup)
        : null;

    data.runs.push(record);
    data.runningAverages = rebuildRunningAverages(data.runs);

    fs.writeFileSync(STATS_FILE, JSON.stringify(data, null, 2), "utf8");

    return {
        record,
        bucket: data.runningAverages[bucketKey],
        priorBucket,
        filePath: STATS_FILE
    };
}

function fmtMs(ms) {
    if (!Number.isFinite(ms)) return "n/a";
    if (ms >= 60000) {
        const mins = Math.floor(ms / 60000);
        const secs = ((ms % 60000) / 1000).toFixed(2);
        return `${mins}m ${secs}s`;
    }
    if (ms >= 1000) {
        return `${(ms / 1000).toFixed(2)}s`;
    }
    return `${Math.round(ms)} ms`;
}

function fmtDelta(current, baseline) {
    if (!Number.isFinite(current) || !Number.isFinite(baseline)) return "";
    const diff = Math.round(current - baseline);
    if (diff === 0) return "0 ms";
    const sign = diff > 0 ? "+" : "-";
    return `${sign}${fmtMs(Math.abs(diff))}`;
}

function printSummaryRow(label, currentVal, avgVal, priorVal, { isMs = true } = {}) {
    const fmt = v => (isMs ? fmtMs(v) : Number.isFinite(v) ? v.toFixed(2) : "n/a");
    const delta =
        isMs && Number.isFinite(currentVal) && Number.isFinite(priorVal)
            ? fmtDelta(currentVal, priorVal)
            : Number.isFinite(currentVal) && Number.isFinite(priorVal)
                ? `${currentVal - priorVal >= 0 ? "+" : ""}${(currentVal - priorVal).toFixed(2)}`
                : "—";

    console.log(
        `  ${label.padEnd(28)} ${fmt(currentVal).padStart(10)}   ` +
        `${fmt(avgVal).padStart(10)}   ${delta.padStart(10)}`
    );
}

function printRunSummary({ record, bucket, priorBucket, filePath }) {
    const partialNote = bucket.partialRuns > 0
        ? `, excludes ${bucket.partialRuns} partial`
        : "";
    const statusLabel = record.completed
        ? "completed"
        : `partial: ${record.stopReason}`;

    console.log(
        `\n--- Farm Stats: ${record.gameName} (${record.completedCount}/${record.targetCount} ${statusLabel}) ---`
    );
    console.log(
        `  ${"Metric".padEnd(28)} ${"This Run".padStart(10)}   ` +
        `${`Avg (n=${bucket.completedRuns})`.padStart(10)}   ${"vs Prev".padStart(10)}`
    );
    if (partialNote) {
        console.log(`  (Running averages use completed runs only${partialNote})`);
    }

    printSummaryRow(
        "Total run duration",
        record.runDurationMs,
        bucket.avgRunDurationMs,
        priorBucket?.avgRunDurationMs
    );
    printSummaryRow(
        "Avg puzzle (incl. final)",
        record.avgPuzzleTotalMs,
        bucket.avgPuzzleTotalMs,
        priorBucket?.avgPuzzleTotalMs
    );
    printSummaryRow(
        "Avg full cycle (start->next)",
        record.avgFullCycleMs,
        bucket.avgFullCycleMs,
        priorBucket?.avgFullCycleMs
    );
    printSummaryRow(
        "Avg solve -> completion",
        record.avgSolveToCompleteMs,
        bucket.avgSolveToCompleteMs,
        priorBucket?.avgSolveToCompleteMs
    );
    printSummaryRow(
        "Missed cells / run",
        record.missedCellSummary.totalMissedCells,
        bucket.avgMissedCellsPerRun,
        priorBucket?.avgMissedCellsPerRun,
        { isMs: false }
    );

    console.log("\n  Per-puzzle interval averages (Repair subset is inside Completion wait):");
    for (const key of INTERVAL_KEYS) {
        printSummaryRow(
            INTERVAL_LABELS[key],
            record.intervalAveragesMs[key],
            bucket.avgIntervalMs[key],
            priorBucket?.avgIntervalMs[key]
        );
    }

    if (record.missedCellSummary.totalMissedCells > 0) {
        console.log("\n  Missed cells this run:");
        for (const g of record.games) {
            if (!g.missedCells.length) continue;
            const details = g.missedCells
                .map(
                    c =>
                        `${c.cell}=${c.value} (${c.attempts} attempts` +
                        `${c.repaired ? "" : ", unrepaired"})`
                )
                .join(", ");
            console.log(`    Game ${g.game}: ${details}`);
        }
    } else {
        console.log("\n  Missed cells this run: 0");
    }

    console.log(`\nSaved farm stats to: ${filePath}`);
}

module.exports = {
    STATS_FILE,
    createRepairTracker,
    createRunStats,
    createGameStats,
    recordFarmRun,
    printRunSummary
};