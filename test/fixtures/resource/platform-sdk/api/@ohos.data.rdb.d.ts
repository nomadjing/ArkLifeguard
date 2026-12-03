import { ResultSet as _ResultSet } from './data/rdb/resultSet';
declare namespace rdb {
    type ResultSet = _ResultSet;
    interface RdbStore {
        query(): Promise<ResultSet>;
        querySql(sql: string): Promise<ResultSet>;
    }
}
export default rdb;
