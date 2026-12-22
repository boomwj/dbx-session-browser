declare module "oracledb" {
  export interface OracleConnection {
    execute(sql: string): Promise<unknown>;
    close(): Promise<void>;
  }
  export interface OracleModule {
    thin: boolean;
    getConnection(config: {
      user: string;
      password: string;
      connectString: string;
    }): Promise<OracleConnection>;
  }
  const oracledb: OracleModule;
  export default oracledb;
}
