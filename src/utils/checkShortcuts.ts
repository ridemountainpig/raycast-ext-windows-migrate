import fs from "fs";
import path from "path";
import type { ShortcutCheckResult, ShortcutMatch } from "../types/index.js";
import {
    IGNORED_DIRECTORIES,
    SUPPORTED_FILE_EXTENSIONS,
} from "../constants/index.js";

const SHORTCUT_PATTERN =
    /shortcut\s*=\s*\{\s*\{\s*(?:(?:modifiers\s*:\s*\[([^\]]*)\]\s*,?\s*key\s*:\s*["']([^"']+)["'])|(?:key\s*:\s*["']([^"']+)["']\s*,?\s*modifiers\s*:\s*\[([^\]]*)\]))\s*,?\s*\}\s*\}/g;

const MAC_SPECIFIC_MODIFIERS = ["cmd", "opt"];
const SHORTCUT_FILE_EXTENSIONS = [".tsx", ".jsx"] as const;

interface ShortcutMatchWithRange extends ShortcutMatch {
    start: number;
    end: number;
}

function convertModifierToWindows(modifier: string): string {
    switch (modifier) {
        case "cmd":
            return "ctrl";
        case "opt":
            return "alt";
        default:
            return modifier;
    }
}

function parseModifiers(modifiersStr: string): string[] {
    const matches = modifiersStr.match(/["']([^"']+)["']/g);
    if (!matches) return [];
    return matches.map((m) => m.replace(/["']/g, ""));
}

function needsConversion(modifiers: string[]): boolean {
    return modifiers.some((mod) => MAC_SPECIFIC_MODIFIERS.includes(mod));
}

function generateCrossPlatformShortcut(
    modifiers: string[],
    key: string,
): string {
    const windowsModifiers = modifiers.map(convertModifierToWindows);

    const macModifiersStr = modifiers.map((m) => `"${m}"`).join(", ");
    const winModifiersStr = windowsModifiers.map((m) => `"${m}"`).join(", ");

    return `shortcut={{
          macOS: { modifiers: [${macModifiersStr}], key: "${key}" },
          Windows: { modifiers: [${winModifiersStr}], key: "${key}" },
        }}`;
}

function isInsideStringOrComment(content: string, index: number): boolean {
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;
    let escaped = false;

    for (let i = 0; i < index; i++) {
        const char = content[i];
        const next = content[i + 1];

        if (inLineComment) {
            if (char === "\n") inLineComment = false;
            continue;
        }

        if (inBlockComment) {
            if (char === "*" && next === "/") {
                inBlockComment = false;
                i++;
            }
            continue;
        }

        if (inSingleQuote || inDoubleQuote || inTemplate) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === "\\") {
                escaped = true;
                continue;
            }
            if (inSingleQuote && char === "'") inSingleQuote = false;
            if (inDoubleQuote && char === '"') inDoubleQuote = false;
            if (inTemplate && char === "`") inTemplate = false;
            continue;
        }

        if (char === "/" && next === "/") {
            inLineComment = true;
            i++;
            continue;
        }
        if (char === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
        }

        if (char === "'") inSingleQuote = true;
        if (char === '"') inDoubleQuote = true;
        if (char === "`") inTemplate = true;
    }

    return (
        inSingleQuote ||
        inDoubleQuote ||
        inTemplate ||
        inLineComment ||
        inBlockComment
    );
}

function isInJsxTagContext(content: string, index: number): boolean {
    const before = content.slice(0, index);
    const lastOpen = before.lastIndexOf("<");
    const lastClose = before.lastIndexOf(">");

    if (lastOpen === -1 || lastOpen < lastClose) {
        return false;
    }

    return content.indexOf(">", index) !== -1;
}

function findShortcutsInFile(filePath: string): {
    matches: ShortcutMatchWithRange[];
    readFailed: boolean;
} {
    try {
        const content = fs.readFileSync(filePath, "utf-8");
        const matches: ShortcutMatchWithRange[] = [];

        let match: RegExpExecArray | null;
        const regex = new RegExp(SHORTCUT_PATTERN.source, "g");

        while ((match = regex.exec(content)) !== null) {
            if (
                isInsideStringOrComment(content, match.index) ||
                !isInJsxTagContext(content, match.index)
            ) {
                continue;
            }

            const fullMatch = match[0];
            const modifiersStr = match[1] ?? match[4] ?? "";
            const key = match[2] ?? match[3] ?? "";

            // Skip if key is empty
            if (!key) {
                continue;
            }

            const modifiers = parseModifiers(modifiersStr);

            if (needsConversion(modifiers)) {
                // Calculate line number
                const linesBeforeMatch = content
                    .substring(0, match.index)
                    .split("\n");
                const lineNumber = linesBeforeMatch.length;

                matches.push({
                    original: fullMatch,
                    modifiers,
                    key,
                    lineNumber,
                    start: match.index,
                    end: match.index + fullMatch.length,
                });
            }
        }

        return { matches, readFailed: false };
    } catch (error) {
        const errorMessage =
            error instanceof Error ? error.message : String(error);
        console.error(`Failed to read file: ${filePath}`, errorMessage);
        return { matches: [], readFailed: true };
    }
}

function updateShortcutsInFile(filePath: string): {
    updated: boolean;
    changes: ShortcutMatch[];
} {
    try {
        let content = fs.readFileSync(filePath, "utf-8");
        const result = findShortcutsInFile(filePath);
        const matches = result.matches;

        if (result.readFailed || matches.length === 0) {
            return { updated: false, changes: [] };
        }

        const sortedMatches = [...matches].sort((a, b) => b.start - a.start);
        for (const match of sortedMatches) {
            const replacement = generateCrossPlatformShortcut(
                match.modifiers,
                match.key,
            );
            content =
                content.slice(0, match.start) +
                replacement +
                content.slice(match.end);
        }

        fs.writeFileSync(filePath, content, "utf-8");

        return {
            updated: true,
            changes: matches.map(({ start, end, ...rest }) => rest),
        };
    } catch (error) {
        const errorMessage =
            error instanceof Error ? error.message : String(error);
        console.error(`Failed to update file: ${filePath}`, errorMessage);
        return { updated: false, changes: [] };
    }
}

function scanDirectoryForShortcuts(
    dir: string,
    extensions: readonly string[] = SUPPORTED_FILE_EXTENSIONS,
): { filesWithShortcuts: Map<string, ShortcutMatch[]>; failedFiles: string[] } {
    const filesWithShortcuts = new Map<string, ShortcutMatch[]>();
    const failedFiles = new Set<string>();

    function scan(currentDir: string): void {
        try {
            const entries = fs.readdirSync(currentDir, { withFileTypes: true });

            for (const entry of entries) {
                const fullPath = path.join(currentDir, entry.name);

                if (entry.isDirectory()) {
                    if (
                        !(IGNORED_DIRECTORIES as readonly string[]).includes(
                            entry.name,
                        )
                    ) {
                        scan(fullPath);
                    }
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name);
                    if (extensions.includes(ext)) {
                        const result = findShortcutsInFile(fullPath);
                        if (result.readFailed) {
                            failedFiles.add(fullPath);
                        } else if (result.matches.length > 0) {
                            filesWithShortcuts.set(fullPath, result.matches);
                        }
                    }
                }
            }
        } catch (error) {
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            console.error(
                `Failed to scan directory: ${currentDir}`,
                errorMessage,
            );
            failedFiles.add(currentDir);
        }
    }

    scan(dir);
    return { filesWithShortcuts, failedFiles: Array.from(failedFiles) };
}

export function checkShortcuts(projectPath: string): ShortcutCheckResult {
    const { filesWithShortcuts } = scanDirectoryForShortcuts(
        projectPath,
        SHORTCUT_FILE_EXTENSIONS,
    );

    const files: { path: string; shortcuts: ShortcutMatch[] }[] = [];
    filesWithShortcuts.forEach((shortcuts, filePath) => {
        files.push({ path: filePath, shortcuts });
    });

    return {
        hasShortcuts: files.length > 0,
        totalCount: files.reduce((acc, f) => acc + f.shortcuts.length, 0),
        files,
    };
}

export function updateShortcuts(projectPath: string): {
    success: boolean;
    message: string;
    updatedFiles: { path: string; changes: ShortcutMatch[] }[];
    failedFiles?: string[];
} {
    const { filesWithShortcuts, failedFiles: scanFailedFiles } =
        scanDirectoryForShortcuts(projectPath, SHORTCUT_FILE_EXTENSIONS);

    if (filesWithShortcuts.size === 0 && scanFailedFiles.length === 0) {
        return {
            success: true,
            message: "No shortcuts found that need Windows support",
            updatedFiles: [],
        };
    }

    const updatedFiles: { path: string; changes: ShortcutMatch[] }[] = [];
    const failedFiles = [...scanFailedFiles];

    filesWithShortcuts.forEach((_, filePath) => {
        const result = updateShortcutsInFile(filePath);
        if (result.updated) {
            updatedFiles.push({ path: filePath, changes: result.changes });
        } else {
            failedFiles.push(filePath);
        }
    });

    if (failedFiles.length > 0) {
        return {
            success: false,
            message: `Failed to process ${failedFiles.length} file(s). Successfully updated ${updatedFiles.length} file(s).`,
            updatedFiles,
            failedFiles,
        };
    }

    if (updatedFiles.length === 0) {
        return {
            success: true,
            message: "No shortcuts were updated",
            updatedFiles: [],
        };
    }

    const totalChanges = updatedFiles.reduce(
        (acc, f) => acc + f.changes.length,
        0,
    );

    return {
        success: true,
        message: `Updated ${totalChanges} shortcut(s) in ${updatedFiles.length} file(s) to support Windows`,
        updatedFiles,
    };
}
