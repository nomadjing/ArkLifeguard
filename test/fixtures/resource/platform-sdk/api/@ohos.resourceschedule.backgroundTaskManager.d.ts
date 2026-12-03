declare namespace backgroundTaskManager {
    interface DelaySuspendInfo { requestId: number; }
    function requestSuspendDelay(reason: string, callback: () => void): DelaySuspendInfo;
    function cancelSuspendDelay(requestId: number): void;
}
export default backgroundTaskManager;
