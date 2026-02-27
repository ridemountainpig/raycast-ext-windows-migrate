import fs from "fs";
import path from "path";
import type { ShortcutCheckResult, ShortcutMatch } from "../types/index.js";
import {
    IGNORED_DIRECTORIES,
    SUPPORTED_FILE_EXTENSIONS,
} from "../constants/index.js";

const SHORTCUT_PATTERN =
    /shortcut\s*=\s*\{\s*\{\s*(?:(?:modifiers\s*:\s*\[([^\]]*)\]\s*,?\s*key\s*:\s*["']([^"']+)["'])|(?:key\s*:\s*["']([^"']+)["']\s*,?\s*modifiers\s*:\s*\[([^\]]*)\]))\s*,?\s*\}\s*\}/g;

const COMMON_SHORTCUT_PATTERN =
    /shortcut\s*=\s*\{?\s*Keyboard\.Shortcut\.Common\./;

const MAC_SPECIFIC_MODIFIERS = ["cmd", "opt"];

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

function findShortcutsInFile(filePath: string): ShortcutMatch[] {
    try {
        const content = fs.readFileSync(filePath, "utf-8");
        const matches: ShortcutMatch[] = [];

        let match: RegExpExecArray | null;
        const regex = new RegExp(SHORTCUT_PATTERN.source, "g");

        while ((match = regex.exec(content)) !== null) {
            const fullMatch = match[0];
            const modifiersStr = match[1] ?? match[4] ?? "";
            const key = match[2] ?? match[3] ?? "";

            // Skip if key is empty
            if (!key) {
                continue;
            }

            // Check context to skip Keyboard.Shortcut.Common patterns
            const beforeMatch = content.substring(
                Math.max(0, match.index - 50),
                match.index,
            );
            if (COMMON_SHORTCUT_PATTERN.test(beforeMatch + fullMatch)) {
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
                });
            }
        }

        return matches;
    } catch (error) {
        const errorMessage =
            error instanceof Error ? error.message : String(error);
        console.error(`Failed to read file: ${filePath}`, errorMessage);
        return [];
    }
}

function updateShortcutsInFile(filePath: string): {
    updated: boolean;
    changes: ShortcutMatch[];
} {
    try {
        let content = fs.readFileSync(filePath, "utf-8");
        const matches = findShortcutsInFile(filePath);

        if (matches.length === 0) {
            return { updated: false, changes: [] };
        }

        for (const match of matches) {
            const replacement = generateCrossPlatformShortcut(
                match.modifiers,
                match.key,
            );
            content = content.replace(match.original, replacement);
        }

        fs.writeFileSync(filePath, content, "utf-8");

        return { updated: true, changes: matches };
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
): Map<string, ShortcutMatch[]> {
    const filesWithShortcuts = new Map<string, ShortcutMatch[]>();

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
                        const matches = findShortcutsInFile(fullPath);
                        if (matches.length > 0) {
                            filesWithShortcuts.set(fullPath, matches);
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
        }
    }

    scan(dir);
    return filesWithShortcuts;
}

export function checkShortcuts(projectPath: string): ShortcutCheckResult {
    const filesWithShortcuts = scanDirectoryForShortcuts(projectPath);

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
} {
    const filesWithShortcuts = scanDirectoryForShortcuts(projectPath);

    if (filesWithShortcuts.size === 0) {
        return {
            success: true,
            message: "No shortcuts found that need Windows support",
            updatedFiles: [],
        };
    }

    const updatedFiles: { path: string; changes: ShortcutMatch[] }[] = [];

    filesWithShortcuts.forEach((_, filePath) => {
        const result = updateShortcutsInFile(filePath);
        if (result.updated) {
            updatedFiles.push({ path: filePath, changes: result.changes });
        }
    });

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
