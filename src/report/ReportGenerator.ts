import fs from 'node:fs';
import path from 'node:path';
import type { ProjectAnalysisResult } from '../application';
import { LifecycleReportGenerator } from './LifecycleReportGenerator';
import { SolverStatisticsReportGenerator } from './SolverStatisticsReportGenerator';

export type ReportFormat = 'json' | 'text' | 'html' | 'markdown';
export interface ReportOptions { format: ReportFormat; outputPath?: string; title?: string; details?: boolean }

function visibleFilePath(filePath?: string): string | undefined {
    return filePath?.startsWith('[synthetic] ') ? '[synthetic]' : filePath;
}

export function compactObligationModule(module: ProjectAnalysisResult['resourceAnalysis']) {
    const location = (item: { filePath: string; line: number; col: number }) => ({
        ...item, filePath: visibleFilePath(item.filePath) ?? item.filePath,
    });
    return {
        enabled: module.enabled,
        status: module.status,
        success: module.success,
        diagnostics: module.diagnostics.map(item => ({
            ...item, allocation: location(item.allocation), boundary: location(item.boundary),
            evidence: item.evidence.map(location),
            ...(item.skippedCleanup ? { skippedCleanup: location(item.skippedCleanup) } : {}),
        })),
        ...(module.error ? { error: module.error } : {}),
    };
}

/** Serializes diagnostics and optional research details in one report. */
export class ReportGenerator {
    generate(result: ProjectAnalysisResult, options: ReportOptions): string {
        const details = options.details ? this.details(result) : undefined;
        const content = options.format === 'json'
            ? JSON.stringify({ ...this.compactJson(result), ...(details ? { details } : {}) }, null, 2)
            : options.format === 'html' ? this.html(result, options, details)
                : this.lines(result, options, options.format === 'markdown').join('\n') +
                    (details ? this.textDetails(details, options.format === 'markdown') : '');
        if (options.outputPath) {
            const output = path.resolve(options.outputPath);
            fs.mkdirSync(path.dirname(output), { recursive: true });
            fs.writeFileSync(output, content, 'utf8');
        }
        return content;
    }

    private details(result: ProjectAnalysisResult) {
        return {
            settings: result.settings,
            lifecycle: new LifecycleReportGenerator().build(result),
            ifds: {
                ...new SolverStatisticsReportGenerator().build(result),
                ...(result.nullness.solverStatistics ? { nullness: {
                    statistics: result.nullness.solverStatistics,
                    breakdown: result.nullness.solverBreakdown,
                } } : {}),
            },
        };
    }

    private textDetails(details: object, markdown: boolean): string {
        const json = JSON.stringify(details, null, 2);
        return markdown ? ['', '', '## 报告细节', '', '```json', json, '```'].join('\n')
            : `\n\n【报告细节】\n\n${json}`;
    }

    private compactJson(result: ProjectAnalysisResult): object {
        return {
            schemaVersion: result.schemaVersion, analysisKind: result.analysisKind,
            status: result.status, project: result.project,
            summary: {
                nullDereferences: result.summary.nullDereferences,
                resourceLeaks: result.resourceAnalysis.diagnostics.length,
                ...(result.listenerAnalysis ? { listenerLeaks: result.listenerAnalysis.diagnostics.length } : {}),
            },
            nullness: {
                enabled: result.nullness.enabled, success: result.nullness.success,
                diagnostics: result.nullness.diagnostics,
                ...(result.nullness.error ? { error: result.nullness.error } : {}),
            },
            resourceAnalysis: compactObligationModule(result.resourceAnalysis),
            ...(result.listenerAnalysis ? { listenerAnalysis: compactObligationModule(result.listenerAnalysis) } : {}),
            duration: { total: result.duration.total }, warnings: result.warnings, errors: result.errors,
        };
    }

    private lines(result: ProjectAnalysisResult, options: ReportOptions, markdown = false): string[] {
        const heading = (title: string): string => markdown ? `## ${title}` : `【${title}】`;
        const resource = result.resourceAnalysis;
        const count = (enabled: boolean, success: boolean, value: number): string | number =>
            !enabled ? '未启用' : !success ? '失败' : value;
        const lines = [markdown ? `# ${options.title ?? 'ArkLifeguard HarmonyOS 静态分析报告'}`
            : options.title ?? 'ArkLifeguard HarmonyOS 静态分析报告', '',
            `项目: ${result.project.name}`, `路径: ${result.project.path}`, `状态: ${result.status}`,
            `时间: ${result.project.analyzedAt}`, '', heading('结果摘要'), '',
            `空指针报告: ${count(result.nullness.enabled, result.nullness.success, result.nullness.diagnostics.length)}`,
            `资源泄漏报告: ${count(resource.enabled, resource.success, resource.diagnostics.length)}`,
            `总耗时: ${result.duration.total}ms`, '', heading('资源泄漏诊断'), ''];
        if (!resource.enabled) lines.push('未启用资源泄漏分析。');
        else if (!resource.success) lines.push(`分析失败：${resource.error ?? '未知错误'}`);
        else if (!resource.diagnostics.length) lines.push('未检出资源泄漏候选问题。');
        else for (const item of resource.diagnostics) {
            lines.push(`- ${item.ruleId}：${item.reason}${item.asyncLeak ? '（异步分析）' : ''}`,
                `  创建：${this.locationText(item.allocation)}`, `  边界：${this.locationText(item.boundary)}`);
            for (const event of item.evidence.slice(1, -1)) lines.push(`  关键节点：${this.locationText(event)}`);
        }
        lines.push(...this.listenerLines(result, markdown), '', heading('空指针诊断'), '');
        if (!result.nullness.enabled) lines.push('未启用空指针分析。');
        else if (!result.nullness.success) lines.push(`分析失败：${result.nullness.error ?? '未知错误'}`);
        else if (!result.nullness.diagnostics.length) lines.push('未检出空指针候选问题。');
        else for (const item of result.nullness.diagnostics) lines.push(`- ${item.description}（${item.confidence}）`,
            `  位置：${this.locationText(item.dereference)}`, `  来源：${this.locationText(item.source)}`,
            `  访问路径：${item.accessPath}（${item.nullness}）`);
        if (result.warnings.length) lines.push('', heading('警告'), '', ...result.warnings);
        if (result.errors.length) lines.push('', heading('错误'), '', ...result.errors);
        return lines;
    }

    private html(result: ProjectAnalysisResult, options: ReportOptions, details?: object): string {
        const title = this.escape(options.title ?? 'ArkLifeguard HarmonyOS 静态分析报告');
        const lines = this.lines(result, options);
        const body = lines.slice(1).filter(Boolean).map(line =>
            /^【.+】$/.test(line) ? `<h2>${this.escape(line.slice(1, -1))}</h2>`
                : `<p>${this.escape(line)}</p>`).join('\n') +
            (details ? `<h2>报告细节</h2><pre>${this.escape(JSON.stringify(details, null, 2))}</pre>` : '');
        return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:14px/1.6 system-ui,sans-serif;max-width:1100px;margin:32px auto;padding:0 20px;color:#202124}h1,h2{color:#16324f}p{white-space:pre-wrap;overflow-wrap:anywhere}</style>
</head><body><h1>${title}</h1>${body}</body></html>`;
    }

    private listenerLines(result: ProjectAnalysisResult, markdown: boolean): string[] {
        const listener = result.listenerAnalysis;
        if (!listener) return [];
        const lines = ['', markdown ? '## Listener 注册清理' : '【Listener 注册清理】', ''];
        if (!listener.enabled) return [...lines, '未启用。'];
        if (!listener.success) lines.push(`分析未完成：${listener.error ?? '未知错误'}`);
        else lines.push(`未解除注册候选：${listener.diagnostics.length}。`);
        for (const item of listener.diagnostics) lines.push(
            `- ${item.ruleId}：${item.reason}`,
            `  注册：${this.locationText(item.allocation)}；边界：${this.locationText(item.boundary)}`);
        return lines;
    }

    private locationText(location: { relativePath?: string; filePath?: string; line: number; col: number }): string {
        return `${location.relativePath ?? visibleFilePath(location.filePath) ?? 'unknown'}:${location.line}:${location.col}`;
    }
    private escape(value: unknown): string {
        return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    }
}
