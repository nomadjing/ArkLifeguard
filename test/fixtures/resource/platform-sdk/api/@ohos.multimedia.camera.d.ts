declare namespace camera {
    interface Session { release(): Promise<void>; }
    interface CaptureSession { release(): Promise<void>; }
    interface CameraInput { open(): Promise<void>; close(): Promise<void>; }
    interface CameraManager {
        createCaptureSession(): CaptureSession;
        createSession<T extends Session>(mode: number): T;
        createCameraInput(position: number, type: number): CameraInput;
    }
}
export default camera;
