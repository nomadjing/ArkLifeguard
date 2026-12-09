import { beforeAll, describe, expect, it } from 'vitest';
import type { ArkMethod, Scene } from '../../src/adapter/arkanalyzer';
import { ResourceRunner } from '../../src/analysis/resourceleak';
import { ResourceFact, resourceValueKey } from '../../src/analysis/resourceleak/ResourceFact';
import { ResourceProblem } from '../../src/analysis/resourceleak/ResourceProblem';
import type { ResourceRule } from '../../src/analysis/resourceleak';
import { createLifecycleModelCreator } from '../../src/lifecycle';
import { buildResourceScene } from '../helpers/buildScene';

describe('new resource-leak IFDS flow', () => {
    let scene: Scene;
    let rules: ResourceRule[];

    const method = (name: string): ArkMethod => {
        const found = scene.getMethods().find(candidate =>
            candidate.getSignature().getMethodSubSignature().getMethodName() === name &&
            candidate.getDeclaringArkClass().getName() === 'FlowCases');
        if (!found) throw new Error(`missing method ${name}`);
        return found;
    };

    const signature = (className: string, methodName: string): string => {
        for (const owner of scene.getMethods()) {
            for (const stmt of owner.getCfg()?.getStmts() ?? []) {
                const candidate = stmt.getInvokeExpr()?.getMethodSignature();
                if (candidate?.getDeclaringClassSignature().getClassName() === className &&
                    candidate.getMethodSubSignature().getMethodName() === methodName) {
                    return candidate.toString();
                }
            }
        }
        const declared = scene.getMethods().find(candidate =>
            candidate.getDeclaringArkClass().getName() === className &&
            candidate.getSignature().getMethodSubSignature().getMethodName() === methodName);
        if (declared) return declared.getSignature().toString();
        throw new Error(`missing API ${className}.${methodName}`);
    };

    const run = (name: string) => new ResourceRunner(scene, rules).runWithDummyMain(method(name));

    beforeAll(() => {
        scene = buildResourceScene('flow');
        rules = [
            {
                id: 'HandleNotReleased', scope: 'resource',
                allocators: [{ methodSignature: signature('Handle', 'open'),
                    handleLocation: { kind: 'return' } }],
                releasers: [{ methodSignature: signature('Handle', 'release'),
                    handleLocation: { kind: 'base' } }],
            },
            {
                id: 'OtherNotClosed', scope: 'resource',
                allocators: [{ methodSignature: signature('Other', 'open'),
                    handleLocation: { kind: 'return' } }],
                releasers: [{ methodSignature: signature('Other', 'close'),
                    handleLocation: { kind: 'param', index: 0 } }],
            },
            {
                id: 'TokenNotNullified', scope: 'resource',
                allocators: [{ methodSignature: signature('Token', 'subscribe'),
                    handleLocation: { kind: 'return' } }],
                releasers: [], releaseByNullify: true,
            },
        ];
    });

    it('reports an unreleased allocation with an exit location', () => {
        const result = run('leak');
        expect(result.status).toBe('success');
        expect(result.diagnostics).toHaveLength(1);
        expect(result.diagnostics[0]).toMatchObject({
            ruleId: 'HandleNotReleased', reason: 'unreleased',
        });
        expect(result.diagnostics[0].allocation.line).toBeGreaterThan(0);
        expect(result.diagnostics[0].boundary.line).toBeGreaterThan(0);
    });

    it('merges unknown ownership witnesses while preserving release sites', () => {
        const entry = method('leak');
        const [allocation, firstSite, secondSite] = entry.getCfg()!.getStmts();
        const problem = new ResourceProblem(allocation, entry, rules);
        const first = ResourceFact.allocate(rules[0].id, allocation)
            .derive({ eventSite: firstSite });
        const second = first.derive({ eventSite: secondSite });
        expect(problem.factEqual(first, second)).toBe(true);
        expect(problem.factHash(first)).toBe(problem.factHash(second));
        expect(problem.factEqual(first.derive({ state: 'released' }),
            second.derive({ state: 'released' }))).toBe(false);
    });

    it('releases an alias and a value passed through a direct call', () => {
        expect(run('releaseAlias').diagnostics).toEqual([]);
        expect(run('releaseInCallee').diagnostics).toEqual([]);
    });

    it('runs finally before returning or propagating a caught/uncaught throw', () => {
        for (const name of ['finallyReturn', 'finallyThrow', 'finallyCatchReturn', 'finallyNested', 'finallyNestedThrow']) {
            const result = run(name);
            expect(result.status, name).toBe('success');
            expect(result.diagnostics, name).toEqual([]);
        }
    });

    it('preserves returned resource identity across finally and caller cleanup', () => {
        for (const name of ['finallyFactoryCaller', 'finallySnapshotCaller', 'finallyOverridesThrowCaller', 'finallyBranchCaller']) {
            expect(run(name).diagnostics, name).toEqual([]);
        }
        expect(run('finallyOverride').diagnostics).toHaveLength(1);
        expect(run('finallyThrowOverridesReturnCaller').diagnostics).toHaveLength(1);
    });

    it('reports both conditional and missing cleanup in finally', () => {
        expect(run('finallyMissingCleanup').diagnostics).toHaveLength(1);
        expect(run('finallyConditional').diagnostics).toMatchObject([{ reason: 'partially-released' }]);
    });

    it('does not resurrect allocated resources through invented caller exceptions', () => {
        expect(run('finallyCallChain').diagnostics).toEqual([]);
        expect(run('ordinaryCallBeforeRelease').diagnostics).toEqual([]);
    });

    it('maps a returned resource back to its caller', () => {
        expect(run('releaseFactoryResult').diagnostics).toEqual([]);
    });

    it.each(['leakFactoryResult', 'mixedFactoryConsumers', 'releaseOneFactoryResult'])(
        'keeps independent factory acquisitions separate in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toHaveLength(1);
            expect(result.diagnostics[0]).toMatchObject({ ruleId: 'HandleNotReleased', reason: 'unreleased' });
        },
    );

    it.each(['releaseBothFactoryResults', 'releaseFactoryResultInCallback'])(
        'preserves factory acquisition identity through cleanup in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toEqual([]);
        },
    );

    it.each(['releaseOneNestedFactoryField', 'releaseOneWrappedFactoryField',
        'releaseOneMiddleContextFactoryField', 'releaseOneFactoryOwner'])(
        'keeps factory acquisition contexts distinct in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toMatchObject([{ reason: 'unreleased' }]);
            expect(result.diagnostics).toHaveLength(1);
        },
    );

    it.each(['releaseBothNestedFactoryFields', 'releaseBothWrappedFactoryFields',
        'releaseBothMiddleContextFactoryFields', 'releaseBothFactoryOwners'])(
        'matches both factory cleanup contexts in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toEqual([]);
        },
    );

    it('does not release an old allocation through a replaced call-result handle', () => {
        const result = run('overwriteByReturn');
        expect(result.status).toBe('success');
        expect(result.diagnostics).toMatchObject([{ reason: 'overwritten' }]);
        expect(result.diagnostics).toHaveLength(1);
        expect(run('preserveReturnedAlias').diagnostics).toEqual([]);
        expect(run('preserveOtherAlias').diagnostics).toEqual([]);
    });

    it('reports loss of the last handle even if another branch returns the original resource', () => {
        const result = run('conditionalReturnedAlias');
        expect(result.status).toBe('success');
        expect(result.diagnostics).toMatchObject([{ reason: 'overwritten' }]);
        expect(result.diagnostics).toHaveLength(1);
    });

    it.each(['repeatStoreThenRelease', 'repeatLocalThenRelease', 'overwriteFieldInCallee'])(
        'reports the lost old obligation at its overwrite in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toMatchObject([{ reason: 'overwritten' }]);
            expect(result.diagnostics).toHaveLength(1);
            expect(result.diagnostics[0].boundary.line).toBeGreaterThan(0);
        },
    );

    it.each(['repeatStoreWithRelease', 'repeatReplaceAfterRelease', 'preserveCallerAliasAfterFieldOverwrite'])(
        'preserves cleanup and surviving aliases in %s', name => {
            const result = run(name);
            expect(result.status).toBe('success');
            expect(result.diagnostics).toEqual([]);
        },
    );

    it('does not suppress a pre-loop obligation overwritten inside a releasing loop', () => {
        const result = run('preexistingStoreThenRepeatWithRelease');
        expect(result.status).toBe('success');
        expect(result.diagnostics).toMatchObject([{ reason: 'overwritten' }]);
        expect(result.diagnostics).toHaveLength(1);
    });

    it('does not transfer a callee parameter reassignment to the caller local', () => {
        const result = run('parameterAssignmentIsLocal');
        expect(result.status).toBe('success');
        expect(result.diagnostics).toHaveLength(1);
        const allocationLine = method('reassignParameter').getCfg()!.getStmts()
            .find(stmt => stmt.getInvokeExpr()?.getMethodSignature().getMethodSubSignature()
                .getMethodName() === 'open')!.getOriginPositionInfo().getLineNo();
        expect(result.diagnostics[0]).toMatchObject({
            allocation: { line: allocationLine }, reason: 'unreleased',
        });
    });

    it('distinguishes wrong release and overwrite and reports partial release', () => {
        expect(run('wrongRelease').diagnostics.map(item => item.reason)).toEqual(['wrong-release']);
        expect(run('overwritten').diagnostics.map(item => item.reason)).toEqual(['overwritten']);
        expect(run('partial').diagnostics).toMatchObject([{ reason: 'partially-released' }]);
    });

    it('keeps two allocation sites separate', () => {
        const result = run('oneOfTwo');
        expect(result.diagnostics).toHaveLength(1);
        expect(result.diagnostics[0].reason).toBe('unreleased');
    });

    it('keeps same-named locals in different method scopes distinct', () => {
        const first = method('releaseAlias').getBody()?.getLocals().get('handle');
        const second = method('wrongRelease').getBody()?.getLocals().get('handle');
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        expect(resourceValueKey(first!)).not.toBe(resourceValueKey(second!));
    });

    it('carries a receiver field through a second method', () => {
        expect(run('releaseAcrossMethods').diagnostics).toEqual([]);
        expect(run('leakAcrossMethods').diagnostics.map(item => item.reason))
            .toEqual(['unreleased']);
    });

    it('rebases an owner field onto a parameter without conflating owners', () => {
        const released = run('releaseThroughOwnerParameter');
        expect(released.status).toBe('success');
        expect(released.diagnostics).toEqual([]);
        const leaking = run('releaseDifferentOwner');
        expect(leaking.status).toBe('success');
        expect(leaking.diagnostics).toMatchObject([{ reason: 'unreleased' }]);
        expect(leaking.diagnostics).toHaveLength(1);
    });

    it('preserves multiple contracts for one full API signature', () => {
        const shared = { ...rules[0], id: 'SharedHandleContract' };
        const analyze = (name: string) => new ResourceRunner(scene, [rules[0], shared])
            .runWithDummyMain(method(name));
        const leaking = analyze('leak');
        expect(leaking.status).toBe('success');
        expect(leaking.diagnostics.map(item => item.ruleId).sort())
            .toEqual(['HandleNotReleased', 'SharedHandleContract']);
        expect(analyze('releaseAlias').diagnostics).toEqual([]);
    });

    it('keeps unknown ownership uncertain and honors explicit nullification rules', () => {
        expect(run('unknownOwnership').diagnostics).toMatchObject([{
            reason: 'unknown-ownership',
        }]);
        expect(run('nullify').diagnostics).toEqual([]);
        expect(run('returnToCaller').diagnostics).toEqual([]);
        expect(run('storeInContainer').diagnostics).toMatchObject([{
            reason: 'unknown-ownership',
        }]);
    });

    it('accepts matching release in reachable callbacks', () => {
        expect(run('optionalCallbackRelease').diagnostics).toEqual([]);
        expect(run('promiseCallbackRelease').diagnostics).toEqual([]);
        expect(run('releaseThenCallback').diagnostics).toEqual([]);
    });

    it('rejects duplicate rule identities before solving', () => {
        const result = new ResourceRunner(scene, [rules[0], rules[0]])
            .runWithDummyMain(method('leak'));
        expect(result.status).toBe('failed');
        expect(result.error).toContain('重复');
        expect(result.diagnostics).toEqual([]);
    });

    it('rejects listener rules in the resource runner', () => {
        const result = new ResourceRunner(scene, [{ ...rules[0], scope: 'listener' }])
            .runWithDummyMain(method('leak'));
        expect(result.status).toBe('failed');
        expect(result.error).toContain('规则类别不匹配');
    });

    it('keeps an Ability field alive from onCreate to onDestroy', () => {
        const lifecycleScene = buildResourceScene('lifecycle-release');
        const creator = createLifecycleModelCreator(lifecycleScene);
        creator.create();
        const find = (name: string) => {
            for (const owner of lifecycleScene.getMethods()) {
                for (const stmt of owner.getCfg()?.getStmts() ?? []) {
                    const invoked = stmt.getInvokeExpr()?.getMethodSignature();
                    if (invoked?.getDeclaringClassSignature().getClassName() === 'Handle' &&
                        invoked.getMethodSubSignature().getMethodName() === name) {
                        return invoked.toString();
                    }
                }
            }
            throw new Error(`missing Handle.${name}`);
        };
        const result = new ResourceRunner(lifecycleScene, [{
            id: 'HandleNotReleased', scope: 'resource',
            allocators: [{ methodSignature: find('open'), handleLocation: { kind: 'return' } }],
            releasers: [{ methodSignature: find('release'), handleLocation: { kind: 'base' } }],
        }]).runWithDummyMain(creator.getDummyMain());
        expect(result.status).toBe('success');
        expect(result.diagnostics).toEqual([]);

        const leakScene = buildResourceScene('lifecycle-leak');
        const leakCreator = createLifecycleModelCreator(leakScene);
        leakCreator.create();
        const leakAllocator = leakScene.getMethods()
            .flatMap(owner => owner.getCfg()?.getStmts() ?? [])
            .map(stmt => stmt.getInvokeExpr()?.getMethodSignature())
            .find(signature => signature?.getDeclaringClassSignature().getClassName() === 'Handle' &&
                signature.getMethodSubSignature().getMethodName() === 'open');
        const leakReleaser = leakScene.getMethods().find(owner =>
            owner.getDeclaringArkClass().getName() === 'Handle' &&
            owner.getSignature().getMethodSubSignature().getMethodName() === 'release');
        if (!leakAllocator || !leakReleaser) throw new Error('missing lifecycle rule API');
        const leakResult = new ResourceRunner(leakScene, [{
            id: 'HandleNotReleased', scope: 'resource',
            allocators: [{ methodSignature: leakAllocator.toString(),
                handleLocation: { kind: 'return' } }],
            releasers: [{ methodSignature: leakReleaser.getSignature().toString(),
                handleLocation: { kind: 'base' } }],
        }]).runWithDummyMain(leakCreator.getDummyMain());
        expect(leakResult.status).toBe('success');
        expect(leakResult.diagnostics).toMatchObject([{
            ruleId: 'HandleNotReleased', reason: 'unreleased',
        }]);
    });
});
