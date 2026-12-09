# 测试与调试

## 最小验证

先检查直接修改范围，再运行相关单元测试；不默认运行完整套件、构建、E2E 或耗时基准。预计超过两分钟先确认范围。工作区提供 `AGENTS.md` 时，同时遵守其中的测试策略。

| 命令 | 范围 |
| --- | --- |
| `npm run typecheck` | 生产源码 |
| `npm run typecheck:test` | 生产与测试源码 |
| `npm run typecheck:scripts` | 生产与脚本源码 |
| `npm run test:listener` | 注册身份与取消匹配 |
| `npm run test:ifds` / `test:lifecycle` | 求解机制、框架建模；生命周期命令排除受控基准 |
| `npm run test:nullness` | 空指针单测，排除独立大范围 Bench 测试文件 |
| `npm run test:resource` | 资源事实流、十个 SDK 规则家族及正反例 |
| `npm run test:cli` | 应用编排、CLI 和报告契约 |
| `npm test` / `npm run test:watch` | 默认大范围套件 / watch，均排除空指针与生命周期受控基准 |

只验证资源模块的一部分时，直接指定文件：

```bash
./node_modules/.bin/vitest run test/resourceleak/ResourceLeakFlow.test.ts
./node_modules/.bin/vitest run test/resourceleak/HarmonyResourceRules.test.ts
```

测试资产与当前模块对应；已通过的历史次数不作为本版本稳定性或真实应用精度保证。类型检查、正反例、入口契约和真实应用真值解决不同问题。

## 测试精简与保留边界

2026-10-16 快速静态审阅后的处理：

| 范围 | 判断与处理 |
| --- | --- |
| IFDS | 保留事实存储、调用解析、异常路径、队列与摘要回归；这些机制不能靠缺陷基准定位 |
| 生命周期 | 删除重复的 `LifecycleModelCreator.test.ts`；回调集合与多 Ability 已由 factory/collector 测试覆盖，将语句 CFG 归属检查合并到 `FlatLifecycleModelCreator.test.ts` |
| 生命周期 Showcase | 保留：含 Navigation destination 与跨 Ability 通信覆盖，不只是演示输出 |
| 空指针 | 删除无断言、只写文件的 `ArkTSNullSafetyIR.test.ts` 和对应 npm 命令；查看 IR 使用 `inspect:project-ir` |
| 空指针事实与流 | 删除旧 scaffold 的 placeholder 流函数烟测及构造器存在性断言；保留事实语义等价、guard、闭包、await、路径抽象等行为断言 |
| resource / listener | 同一句柄身份、正反例、生命周期清理、模块归属和失败契约；不再测试捕获链或堆解释器预算 |
| application / CLI / report | 保留模块失败隔离、默认检查、参数校验、诊断与统计输出契约 |

这是按断言价值做的静态筛选，不表示其余测试已全部执行或不存在冗余。删除依据应是无行为断言、已有等价覆盖或契约已退出；文件老、小、使用 mock 都不是单独的删除理由。

## IR 与生命周期检查

```bash
npm run inspect:project-ir -- "/path/to/app" \
  --sdk "/path/to/ets" --verbose-ir --output out/project-ir.txt

npm run inspect:dummymain -- "/path/to/app" \
  --sdk "/path/to/ets" --model hierarchical --format both
```

前者检查调用签名、位置和语句 lowering；后者检查框架入口、scope 和生成 CFG。结构更小、回调更少或零诊断都不是精度证明。

## 场景回归

原独立样例已迁入 `test/fixtures`，不再保留独立空指针基准脚本。

```bash
npx vitest run test/nullness/NullnessLifecycleConformance.test.ts
npm run test:lifecycle:benchmark
```

空指针场景使用 `test/fixtures/nullness/lifecycle-conformance/null_pointer_expected.json`，按源头与解引用的 class/method 匹配诊断，纳入默认测试。当前未满足的 9 个旧预期明确标为 todo，不计为通过；旧 oracle 中没有对应源码的 3 个 Async 记录已移除。该断言不验证同一方法内的精确语句位置或完整执行路径，不能替代机制单测。

生命周期受控样例与展示项目分别位于 `test/fixtures/lifecycle/controlled` 和 `test/fixtures/lifecycle/showcase`。受控生命周期测试仍需显式运行，默认命令保持原有排除规则。

新增缺陷优先补入已有机制测试；只有尚未覆盖的入口、传播或生命周期组合才增加场景回归。真实应用的可执行性与规模检查不能代替人工真值或精度评估。

## 真实应用脚本

清单位于 `HarmonyRealApps/meta.json`，源码目录与 SDK 需本机提供。先使用 `--list` 或 `--help` 查看选择范围；不带选择时可能分析完整清单。

```bash
npm run test:resource:real-apps -- --help
npm run test:nullness:real-apps -- --list

npm run test:resource:real-apps -- \
  --project PROJECT_NAME \
  --sdk-root "/path/to/sdk-root" --timeout-ms 180000 \
  --report-details --output out/resource-real-apps.json
```

资源脚本用 `--analysis resource` 或 `--analysis listener` 选择检查，输出 schema 2 的批量报告。诊断位于 `projects[].resourceAnalysis.diagnostics` 或 `projects[].listenerAnalysis.diagnostics`。空指针批量脚本输出 schema 3。两种脚本均可用 `--report-details` 保留研究统计。

逐项目独立进程、超时与增量报告记录执行状态、候选、覆盖、统计和内存。单项目成功只证明执行完成；缺少人工真值时不能计算可信的缺陷 Precision/Recall。

实验输出属于 `out/` 或 `artifacts/validation/`，不作为模块使用说明。保留数据必须带来源、版本/指纹、配置和覆盖；旧输出不代表当前稳定版本的实测结果。

### 逐项目运行 CLI

在仓库根目录运行下面的命令。脚本按清单顺序分析全部项目，将每个应用的 Listener 诊断写到 `out/listener/arklifeguard/<项目名>.json`。

```bash
python3 - <<'PY'
import json
import subprocess
from pathlib import Path

apps_root = Path("HarmonyRealApps")
projects = json.loads((apps_root / "meta.json").read_text(encoding="utf-8"))["projects"]
out = Path("out/listener/arklifeguard")
out.mkdir(parents=True, exist_ok=True)

failed = []
for index, project in enumerate(projects, 1):
    name = project["name"]
    report = out / f"{name}.json"
    print(f"[{index}/{len(projects)}] {name} → {report}", flush=True)
    result = subprocess.run([
        "npm", "run", "cli", "--", "analyze", str(apps_root / project["path"]),
        "--checks", "listener", "--sdk-root", "sdk/default",
        "--format", "json", "--output", str(report),
    ])
    if result.returncode:
        failed.append((name, result.returncode))

print(f"成功 {len(projects) - len(failed)}/{len(projects)}")
for name, code in failed:
    print(f"失败 {name}，退出码 {code}")
raise SystemExit(bool(failed))
PY
```

单项目报告的数量和诊断分别在 `listenerAnalysis.diagnosticCount` 和 `listenerAnalysis.diagnostics`。如需保留 DummyMain 和 IFDS 统计，在参数列表加入 `"--report-details"`。脚本会继续处理失败项目之后的应用，重复运行会覆盖同名报告。
