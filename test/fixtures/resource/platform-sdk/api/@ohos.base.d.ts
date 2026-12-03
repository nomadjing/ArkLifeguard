export interface AsyncCallback<T> {
    (err: Error, data: T): void;
}
