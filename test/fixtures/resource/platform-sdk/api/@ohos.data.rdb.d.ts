import { AsyncCallback } from './@ohos.base';
import { ResultSet as _ResultSet } from './data/rdb/resultSet';
declare namespace rdb {
    type ResultSet = _ResultSet;
    interface RdbStore {
        query(): Promise<ResultSet>;
        query(predicates: Object, columns: string[], callback: AsyncCallback<ResultSet>): void;
        querySql(sql: string): Promise<ResultSet>;
        querySql(sql: string, bindArgs: string[], callback: AsyncCallback<ResultSet>): void;
    }
}
export default rdb;
