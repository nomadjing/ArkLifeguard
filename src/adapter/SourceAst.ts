import { ts, type ArkFile } from './arkanalyzer';

const sources = new WeakMap<ArkFile, ts.SourceFile>();

/** Reuse the parsed source across analysis phases for the same file contents. */
export function getSourceAst(file: ArkFile): ts.SourceFile {
    const code = file.getCode();
    const cached = sources.get(file);
    if (cached?.text === code) return cached;
    const source = ts.createSourceFile(file.getFilePath(), code, ts.ScriptTarget.Latest, true, ts.ScriptKind.ETS);
    sources.set(file, source);
    return source;
}
