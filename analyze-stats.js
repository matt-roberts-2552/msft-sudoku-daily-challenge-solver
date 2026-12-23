const fs = require("fs");
const path = require("path");

const STATS_FILE = path.join(__dirname, "farm-stats.json");
const gameFilter = process.argv[2] ? process.argv[2].toLowerCase() : null;

function mean(values) {
    const nums = values.filter(v => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    return nums.reduce((sum, v) => sum + v, 0) / nums.length;
}

function fmtSec(ms) {
    if (!Number.isFinite(ms)) return "n/a";
    const sign = ms < 0 ? "-" : "";
    return `${sign}${(Math.abs(ms) / 1000).toFixed(2)}s`;
}

function fmtSignedSec(ms) {
    if (!Number.isFinite(ms)) return "n/a";
    if (Math.round(ms) === 0) return "0.00s";
    return `${ms > 0 ? "+" : "-"}${(Math.abs(ms) / 1000).toFixed(2)}s`;
}

function fmtPct(ratio) {
    if (!Number.isFinite(ratio)) return "n/a";
    return `${(ratio * 100).toFixed(1)}%`;
}

function delayProfileKey(run) {
    const d = run.entryDelays || {};
    const sc = run.timingConfig?.safetyCheckEveryCells ?? "?";
    const skip = run.skipAnimations ? "skip" : "noskip";
    const delayLabel = `${d.clickToTypeDelayMs ?? "?"}/${d.keyPressDelayMs ?? "?"}/${d.cellDelayMs ?? "?"}`;
    return `${run.gameName}|${delayLabel}|sc=${sc}|${skip}`;
}

function delaySum(run) {
    const d = run.entryDelays || {};
    return (
        (d.moveDelayMs || 0) +
        (d.clickHoldMs || 0) +
        (d.clickToTypeDelayMs || 0) +
        (d.keyPressDelayMs || 0) +
        (d.cellDelayMs || 0)
    );
}

if (!fs.existsSync(STATS_FILE)) {
    console.error(`No farm-stats.json found at ${STATS_FILE}`);
    process.exit(1);
}

const data = JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
const runs = (data.runs || []).filter(
    r => !gameFilter || String(r.gameName || "").toLowerCase() === gameFilter
);

if (runs.length === 0) {
    console.log("No matching runs found in farm-stats.json.");
    process.exit(0);
}

const groups = new Map();
const globalCleanWaitByGame = new Map();

for (const run of runs) {
    const key = delayProfileKey(run);
    if (!groups.has(key)) {
        const d = run.entryDelays || {};
        const clickPart = (d.moveDelayMs || d.clickHoldMs)
            ? `${d.moveDelayMs || 0}/${d.clickHoldMs || 0}/`
            : "";

        groups.set(key, {
            key,
            gameName: run.gameName,
            skipAnimations: Boolean(run.skipAnimations),
            delaySumMs: delaySum(run),
            safetyCheck: run.timingConfig?.safetyCheckEveryCells ?? "?",
            delayLabel: `${clickPart}${d.clickToTypeDelayMs ?? "?"}/${d.keyPressDelayMs ?? "?"}/${d.cellDelayMs ?? "?"}`,
            runs: 0,
            partialRuns: 0,
            completedGames: 0,
            waitSampleGames: 0,
            cleanWaitMs: [],
            repairedWaitMs: [],
            repairOnlyMs: [],
            entryMs: [],
            entryMsPerCell: [],
            cellsToEnter: [],
            missedCells: 0,
            repairedGames: 0
        });
    }

    const g = groups.get(key);
    g.runs++;
    if (!run.completed) g.partialRuns++;

    const globalKey = `${run.gameName}|${run.skipAnimations ? "skip" : "noskip"}`;
    if (!globalCleanWaitByGame.has(globalKey)) {
        globalCleanWaitByGame.set(globalKey, []);
    }

    for (const game of run.games || []) {
        if (!game.completed) continue;
        const iv = game.intervalsMs || {};
        const hadRepair =
            (game.repairRounds || 0) > 0 || (game.missedCells || []).length > 0;

        g.completedGames++;
        g.missedCells += (game.missedCells || []).length;

        if (Number.isFinite(iv.entryMs) && !game.completedEarly) {
            g.entryMs.push(iv.entryMs);
            if (game.cellsToEnter > 0) {
                g.entryMsPerCell.push(iv.entryMs / game.cellsToEnter);
                g.cellsToEnter.push(game.cellsToEnter);
            }
        }

        if (Number.isFinite(iv.completionWaitMs) && !game.completedEarly) {
            g.waitSampleGames++;
            if (hadRepair) {
                g.repairedGames++;
                g.repairedWaitMs.push(iv.completionWaitMs);
                if (Number.isFinite(iv.repairMs)) {
                    g.repairOnlyMs.push(iv.repairMs);
                }
            } else {
                g.cleanWaitMs.push(iv.completionWaitMs);
                globalCleanWaitByGame.get(globalKey).push(iv.completionWaitMs);
            }
        }
    }
}

const profilesByGame = new Map();
for (const g of groups.values()) {
    const globalKey = `${g.gameName}|${g.skipAnimations ? "skip" : "noskip"}`;
    const cleanWait = mean(g.cleanWaitMs) ?? mean(globalCleanWaitByGame.get(globalKey));
    const repairedWait = mean(g.repairedWaitMs);
    const repairOnly = mean(g.repairOnlyMs);
    const penaltyPerRepairedGame =
        Number.isFinite(cleanWait) && Number.isFinite(repairedWait)
            ? repairedWait - cleanWait
            : null;
    const missGameRate = g.waitSampleGames > 0 ? g.repairedGames / g.waitSampleGames : 0;

    const profile = {
        ...g,
        cleanWait,
        repairedWait,
        repairOnly,
        penaltyPerRepairedGame,
        missGameRate,
        avgEntryMs: mean(g.entryMs),
        avgMsPerCell: mean(g.entryMsPerCell),
        avgCells: mean(g.cellsToEnter)
    };

    if (!profilesByGame.has(g.gameName)) {
        profilesByGame.set(g.gameName, []);
    }
    profilesByGame.get(g.gameName).push(profile);
}

for (const [gameName, profiles] of profilesByGame.entries()) {
    profiles.sort(
        (a, b) =>
            b.delaySumMs - a.delaySumMs ||
            (Number(a.safetyCheck) || 0) - (Number(b.safetyCheck) || 0)
    );
    const baseline = profiles[0];
    const fallbackPenalty = mean(profiles.map(p => p.penaltyPerRepairedGame));

    console.log(`\n=== ${gameName}: Delay Savings vs. Missed-Cell Cost ===`);
    console.log(
        `Baseline: ${baseline.delayLabel} ms (sc=${baseline.safetyCheck}, ` +
        `entry=${fmtSec(baseline.avgEntryMs)}, repaired games=${fmtPct(baseline.missGameRate)})`
    );
    if (Number.isFinite(fallbackPenalty)) {
        console.log(
            `Avg real cost per repaired game: ${fmtSec(fallbackPenalty)} ` +
            `(repaired completionWait minus clean completionWait)`
        );
    }
    console.log("(+Saved/pz = faster entry, +Lost/pz = extra repair cost, +Net/pz = net faster)");

    console.log(
        "\n  " +
        "Delay (ms)".padEnd(13) +
        "SC".padStart(4) +
        "Games".padStart(7) +
        "ms/cell".padStart(9) +
        "Entry".padStart(8) +
        "Miss %".padStart(8) +
        "Saved/pz".padStart(10) +
        "Lost/pz".padStart(9) +
        "Net/pz".padStart(9)
    );

    for (const p of profiles) {
        const effPenalty = p.penaltyPerRepairedGame ?? fallbackPenalty;
        const basePenalty = baseline.penaltyPerRepairedGame ?? fallbackPenalty;

        const savedVsBase =
            Number.isFinite(baseline.avgEntryMs) && Number.isFinite(p.avgEntryMs)
                ? baseline.avgEntryMs - p.avgEntryMs
                : null;
        const lossThis = Number.isFinite(effPenalty) ? p.missGameRate * effPenalty : null;
        const lossBase = Number.isFinite(basePenalty) ? baseline.missGameRate * basePenalty : null;
        const extraLostVsBase =
            Number.isFinite(lossThis) && Number.isFinite(lossBase)
                ? lossThis - lossBase
                : null;
        const netVsBase =
            Number.isFinite(savedVsBase) && Number.isFinite(extraLostVsBase)
                ? savedVsBase - extraLostVsBase
                : null;

        const partialTag = p.partialRuns > 0 ? "*" : "";
        console.log(
            "  " +
            `${p.delayLabel}${partialTag}`.padEnd(13) +
            String(p.safetyCheck).padStart(4) +
            String(p.completedGames).padStart(7) +
            (Number.isFinite(p.avgMsPerCell) ? `${p.avgMsPerCell.toFixed(0)}ms` : "n/a").padStart(9) +
            fmtSec(p.avgEntryMs).padStart(8) +
            fmtPct(p.missGameRate).padStart(8) +
            fmtSignedSec(savedVsBase).padStart(10) +
            fmtSignedSec(extraLostVsBase).padStart(9) +
            fmtSignedSec(netVsBase).padStart(9)
        );
    }

    console.log("\n  Per-profile repair breakdown:");
    for (const p of profiles) {
        const partialNote = p.partialRuns > 0 ? ` (${p.partialRuns} partial run(s))` : "";
        console.log(
            `    ${p.delayLabel} (sc=${p.safetyCheck}): ` +
            `clean wait=${fmtSec(p.cleanWait)}, ` +
            `repaired wait=${fmtSec(p.repairedWait)}, ` +
            `repairMs=${fmtSec(p.repairOnly)}, ` +
            `real penalty=${fmtSec(p.penaltyPerRepairedGame)}, ` +
            `repaired=${p.repairedGames}/${p.waitSampleGames} (${p.missedCells} cell(s))` +
            partialNote
        );
    }

    if (Number.isFinite(fallbackPenalty) && Number.isFinite(baseline.avgCells)) {
        const savedPer5msDrop = 15 * baseline.avgCells;
        const breakEvenMissesPer10 = (savedPer5msDrop * 10) / fallbackPenalty;
        console.log(
            `\n  Break-even estimate (~${Math.round(baseline.avgCells)} cells/puzzle): ` +
            `each -5 ms on farmDelayMs saves ~${fmtSec(savedPer5msDrop)}/puzzle ` +
            `(~${fmtSec(savedPer5msDrop * 10)} per 10 games), ` +
            `breaking even at ~${breakEvenMissesPer10.toFixed(1)} extra repaired game(s) per 10 puzzles.`
        );
    }
}