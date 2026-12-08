import { ArkInstanceInvokeExpr, ArkStaticInvokeExpr, ClassType, FunctionType, type Scene } from '../../adapter/arkanalyzer';
import { InterproceduralCFG } from '../../ifds';
import type { SynchronousCallbackModel } from '../../ifds/CallResolver';

const NONE: ReadonlySet<number> = new Set();
const ARRAY_FOR_EACH_CALLBACK: ReadonlySet<number> = new Set([0]);
const COMPONENT_CONTENT: ReadonlySet<number> = new Set([1]);

/** Verified compiler/framework contracts, independent of application class and method names. */
export function createArkUiSynchronousCallbackModel(scene: Scene): SynchronousCallbackModel {
    return call => {
        const invoke = call.getInvokeExpr();
        if (!(invoke instanceof ArkStaticInvokeExpr) ||
            invoke.getMethodSignature().toString() !== '@%unk/%unk: View.create()') return NONE;
        const type = invoke.getArgs()[0]?.getType();
        if (!(type instanceof ClassType)) return NONE;
        const component = scene.getClass(type.getClassSignature());
        // ArkIR custom-component content slot: require the actual component declaration and function type.
        return component?.hasDecorator('Component') && invoke.getArgs()[1]?.getType() instanceof FunctionType
            ? COMPONENT_CONTENT : NONE;
    };
}

/** Nullness analyzes verified synchronous execution and isolated async activations. */
export function createNullnessInterproceduralCFG(
    scene: Scene,
    reuseCfgIndex = false
): InterproceduralCFG {
    const arkUiCallbacks = createArkUiSynchronousCallbackModel(scene);
    return new InterproceduralCFG(
        scene,
        reuseCfgIndex,
        true,
        call => {
            const arkUi = arkUiCallbacks(call);
            if (arkUi.size > 0) return arkUi;
            const invoke = call.getInvokeExpr();
            if (!(invoke instanceof ArkInstanceInvokeExpr)) return NONE;
            const signature = invoke.getMethodSignature();
            const owner = signature.getDeclaringClassSignature();
            return owner.getClassName() === 'Array' &&
                owner.getDeclaringFileSignature().getProjectName() === 'built-in' &&
                signature.getMethodSubSignature().getMethodName() === 'forEach'
                ? ARRAY_FOR_EACH_CALLBACK
                : NONE;
        }
    );
}
