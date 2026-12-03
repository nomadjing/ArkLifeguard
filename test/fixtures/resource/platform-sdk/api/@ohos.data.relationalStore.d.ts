import { AsyncCallback } from './@ohos.base';

declare namespace relationalStore {
    interface ResultSet { readonly isClosed: boolean; isOpen(): boolean; close(): void; }
    interface RdbStore {
        querySync(): ResultSet;
        query(): Promise<ResultSet>;
        query(predicates: Object, callback: AsyncCallback<ResultSet>): void;
        query(predicates: Object, columns: string[], callback: AsyncCallback<ResultSet>): void;
        querySql(sql: string): Promise<ResultSet>;
        querySql(sql: string, callback: AsyncCallback<ResultSet>): void;
        querySql(sql: string, bindArgs: string[], callback: AsyncCallback<ResultSet>): void;
    }
}
export default relationalStore;
