const fs = require("fs");
const path = require("path");
const util = require("util");

const LOGS_DIR = path.join(__dirname, "..", "logs");
const BANNER_WIDTH = 70;
const ANSI_REGEX = /\x1B\[[0-9;]*[A-Za-z]/g;
const DIVIDER_LINE_REGEX = /^[=\-─━]+$/;

let activeSession = null;

function pad2(value) {
    return String(value).padStart(2, "0");
}

function formatTimestamp(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    return (
        `[${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
        `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}]`
    );
}

function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds].map(pad2).join(":");
}

function stripAnsi(text) {
    return String(text).replace(ANSI_REGEX, "");
}

function formatLogText(rawText, level = "log", date = new Date()) {
    const clean = String(rawText ?? "");
    if (clean === "") return "";

    const tag =
        level === "warn" ? "[WARN] " :
        level === "error" ? "[ERROR] " :
        "";
    const prefix = `${formatTimestamp(date)} ${tag}`;
    const indent = " ".repeat(prefix.length);

    const lines = clean.split(/\r?\n/);
    let sawContentLine = false;

    return lines
        .map(line => {
            if (line.trim() === "") return "";
            if (DIVIDER_LINE_REGEX.test(line.trim())) return line;

            if (!sawContentLine) {
                sawContentLine = true;
                return `${prefix}${line}`;
            }
            return `${indent}${line}`;
        })
        .join("\n");
}

function openLogFile(fileName) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const filePath = path.join(LOGS_DIR, fileName);
    const fd = fs.openSync(filePath, "a");
    return { fd, filePath };
}

function writeRawToFile(state, text) {
    if (state.fd === null || state.fileDisabled) return;
    try {
        fs.writeSync(state.fd, `${stripAnsi(text)}\n`, null, "utf8");
    } catch (err) {
        state.fileDisabled = true;
        try {
            fs.closeSync(state.fd);
        } catch (_) {
            // Ignore close failure after write error
        }
        state.fd = null;
        state.origWarn(
            `${formatTimestamp()} [WARN] Disabled file logging after write failure: ${err.message}`
        );
    }
}

function logBanner(titleOrLines) {
    const lines = Array.isArray(titleOrLines) ? titleOrLines : [titleOrLines];
    if (lines.length === 0) return;

    console.log(`\n${"=".repeat(BANNER_WIDTH)}`);
    for (const line of lines) {
        console.log(line);
    }
    console.log("=".repeat(BANNER_WIDTH));
}

function logSubHeader(title) {
    const pad = Math.max(4, BANNER_WIDTH - title.length - 5);
    console.log(`\n--- ${title} ${"-".repeat(pad)}`);
}

function logFooter(title) {
    console.log("-".repeat(BANNER_WIDTH));
    console.log(title);
    console.log("-".repeat(BANNER_WIDTH));
}

function startLogSession({
    fileName = null,
    logToFile = false,
    sessionTitle = null
} = {}) {
    const startedMs = Date.now();

    if (activeSession) {
        return {
            filePath: activeSession.filePath,
            startedMs,
            getElapsedMs: () => Date.now() - startedMs,
            writeFileOnly: activeSession.writeFileOnly,
            recordErrorToFile: activeSession.recordErrorToFile,
            close() {}
        };
    }

    const origLog = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origError = console.error.bind(console);

    const state = {
        fd: null,
        filePath: null,
        fileDisabled: false,
        closed: false,
        origLog,
        origWarn,
        origError
    };

    if (logToFile && fileName) {
        try {
            const opened = openLogFile(fileName);
            state.fd = opened.fd;
            state.filePath = opened.filePath;
        } catch (err) {
            origWarn(
                `${formatTimestamp()} [WARN] Could not open log file "${fileName}": ${err.message}`
            );
        }
    }

    function emit(level, origFn, args) {
        const raw = util.formatWithOptions({ colors: false }, ...args);
        const formatted = formatLogText(raw, level, new Date());
        origFn(formatted);
        writeRawToFile(state, formatted);
    }

    function writeFileOnly(text, level = "log") {
        if (state.fd === null || state.fileDisabled) return;
        const formatted = formatLogText(text, level, new Date());
        writeRawToFile(state, formatted);
    }

    function recordErrorToFile(err) {
        if (!err) return;
        const text = err.stack || err.message || String(err);
        writeFileOnly(text, "error");
    }

    console.log = (...args) => emit("log", origLog, args);
    console.warn = (...args) => emit("warn", origWarn, args);
    console.error = (...args) => emit("error", origError, args);

    const session = {
        filePath: state.filePath,
        startedMs,
        getElapsedMs: () => Date.now() - startedMs,
        writeFileOnly,
        recordErrorToFile,
        close() {
            if (state.closed) return;
            state.closed = true;

            console.log = origLog;
            console.warn = origWarn;
            console.error = origError;

            if (state.fd !== null) {
                try {
                    fs.closeSync(state.fd);
                } catch (_) {
                    // Ignore close errors during teardown
                }
                state.fd = null;
            }

            if (activeSession === session) {
                activeSession = null;
            }
        }
    };

    activeSession = session;

    if (sessionTitle) {
        logBanner(sessionTitle);
    }

    return session;
}

module.exports = {
    LOGS_DIR,
    BANNER_WIDTH,
    formatTimestamp,
    formatDuration,
    formatLogText,
    logBanner,
    logSubHeader,
    logFooter,
    startLogSession
};