declare namespace http {
    interface HttpRequest {
        /** @throws { Error } Network request failed. */
        request(url: string): Promise<void>;
        destroy(): void;
        acquireForReplay(): Promise<void>;
    }
    function acquireForReplay(handle: HttpRequest): Promise<void>;
    function releaseForReplay(handle: HttpRequest): void;
    function createHttp(): HttpRequest;
}
export default http;
