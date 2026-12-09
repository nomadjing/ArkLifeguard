import { beforeAll, describe, expect, it, vi } from 'vitest';
import 'arkanalyzer';
import type { Scene } from 'arkanalyzer';
import {
    ArkInvokeStmt, ArkStaticInvokeExpr, FunctionType, Local, ViewTreeNode,
} from '../../src/adapter/arkanalyzer';
import { createLifecycleModelCreator } from '../../src/lifecycle';
import { AbilityCollector } from '../../src/lifecycle/AbilityCollector';
import { ViewTreeCallbackExtractor } from '../../src/lifecycle/ViewTreeCallbackExtractor';
import { UIEventType } from '../../src/lifecycle/LifecycleTypes';
import { buildLifecycleScene } from '../helpers/buildScene';

function getClass(scene: Scene, className: string) {
    const arkClass = scene.getClasses().find(item => item.getName() === className);
    expect(arkClass, `Expected class ${className}`).toBeDefined();
    return arkClass!;
}

describe('ViewTreeCallbackExtractor', () => {
    describe('simple project', () => {
        let scene: Scene;
        let extractor: ViewTreeCallbackExtractor;

        beforeAll(() => {
            scene = buildLifecycleScene('simple');
            extractor = new ViewTreeCallbackExtractor(scene);
        });

        it('extracts the onClick callback method', () => {
            const callbacks = extractor.extractFromComponent(getClass(scene, 'Index'));

            expect(callbacks.map(callback => callback.eventType)).toContain(UIEventType.ON_CLICK);
            expect(callbacks.map(callback => callback.callbackMethod.getName())).toContain('handleClick');
        });

        it('fills callbacks into collected components', () => {
            const components = new AbilityCollector(scene).collectAllComponents();

            extractor.fillAllComponentCallbacks(components);

            expect(components.some(component => component.uiCallbacks.length > 0)).toBe(true);
            expect(components.every(component => Array.isArray(component.uiCallbacks))).toBe(true);
        });

        it('returns no callbacks for a class without a ViewTree', () => {
            expect(extractor.extractFromComponent(getClass(scene, 'EntryAbility'))).toEqual([]);
        });
    });

    it('maps the supported UI event families', () => {
        const scene = buildLifecycleScene('complex-ui');
        const callbacks = new ViewTreeCallbackExtractor(scene)
            .extractFromComponent(getClass(scene, 'HomePage'));
        const eventTypes = new Set(callbacks.map(callback => callback.eventType));

        expect(eventTypes.has(UIEventType.ON_CLICK)).toBe(true);
        expect(eventTypes.has(UIEventType.ON_TOUCH)).toBe(true);
        expect(eventTypes.has(UIEventType.ON_CHANGE)).toBe(true);
        expect(eventTypes.has(UIEventType.ON_APPEAR)).toBe(true);
    });

    it('extracts a custom child callback only from the child receiver', () => {
        const scene = buildLifecycleScene('complex-ui');
        const callbacks = new ViewTreeCallbackExtractor(scene)
            .extractFromComponent(getClass(scene, 'ChildComponent'));

        expect(callbacks.map(callback => callback.callbackMethod.getName()))
            .toContain('handleClick');
        const parentCallbacks = new ViewTreeCallbackExtractor(scene)
            .extractFromComponent(getClass(scene, 'HomePage'));
        expect(parentCallbacks.map(callback => callback.callbackMethod.getSignature().toString()))
            .not.toContain(callbacks[0].callbackMethod.getSignature().toString());
    });

    it('skips a component when ArkAnalyzer cannot render a recursive ViewTree signature', () => {
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const componentClass = {
            getName: () => 'RecursiveGenericComponent',
            getViewTree: () => {
                throw new RangeError('Maximum call stack size exceeded');
            },
        };

        expect(new ViewTreeCallbackExtractor({} as Scene)
            .extractFromComponent(componentClass as any)).toEqual([]);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('RecursiveGenericComponent'));
        warning.mockRestore();
    });

    it('retains event names and emits a global callback as a static invocation', () => {
        const scene = buildLifecycleScene('callback-shapes');
        const creator = createLifecycleModelCreator(scene);
        creator.create();
        const callbacks = creator.getComponents()[0].uiCallbacks;
        expect(callbacks.map(callback => [callback.eventType, callback.callbackMethod.getName()]))
            .toEqual(expect.arrayContaining([
                ['onClick', 'globalTap'], ['onDragEnter', 'handleDrag'],
                ['onMouse', 'handleMouse'], ['onVisibleAreaChange', 'handleVisible'],
            ]));
        const call = creator.getDummyMain().getCfg()!.getStmts()
            .map(stmt => stmt.getInvokeExpr())
            .find(invoke => invoke?.getMethodSignature().getMethodSubSignature().getMethodName() === 'globalTap');
        expect(call).toBeInstanceOf(ArkStaticInvokeExpr);
    });

    it('dispatches Canvas ready and XComponent load callbacks from DummyMain', () => {
        const scene = buildLifecycleScene('callback-shapes');
        const creator = createLifecycleModelCreator(scene);
        creator.create();
        const callbacks = creator.getComponents()[0].uiCallbacks;
        for (const [componentType, eventType] of [
            ['Canvas', UIEventType.CANVAS_READY],
            ['XComponent', UIEventType.XCOMPONENT_LOAD],
        ]) {
            const callback = callbacks.find(item => item.componentType === componentType && item.eventType === eventType);
            expect(callback).toBeDefined();
            expect(creator.getDummyMain().getCfg()!.getStmts().some(stmt =>
                stmt.getInvokeExpr()?.getMethodSignature().toString() === callback!.callbackMethod.getSignature().toString(),
            )).toBe(true);
        }
    });

    it('resolves multiple targets and typed registration arguments without duplicating a target', () => {
        const scene = buildLifecycleScene('complex-ui');
        const component = getClass(scene, 'HomePage');
        const first = component.getMethodWithName('handleButtonClick')!;
        const second = component.getMethodWithName('handleTouch')!;
        const stmt = new ArkInvokeStmt(new ArkStaticInvokeExpr(first.getSignature(), [
            new Local('callback', new FunctionType(second.getSignature())),
        ]));
        const root = {
            name: 'Button', children: [], stateValues: new Set(),
            attributes: new Map([['onHover', [stmt, [first.getSignature(), first.getSignature()]]]]),
        } as unknown as ViewTreeNode;
        const rootSpy = vi.spyOn(component.getViewTree()!, 'getRoot').mockReturnValue(root);
        try {
            const callbacks = new ViewTreeCallbackExtractor(scene).extractFromComponent(component);
            expect(callbacks.map(callback => callback.callbackMethod.getName()))
                .toEqual(['handleButtonClick', 'handleTouch']);
            expect(callbacks.every(callback => callback.eventType === UIEventType.ON_HOVER)).toBe(true);
        } finally {
            rootSpy.mockRestore();
        }
    });
});
