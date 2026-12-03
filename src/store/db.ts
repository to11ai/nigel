import postgres from 'postgres'

export type Db = postgres.Sql
export type Tx = postgres.TransactionSql

export function connect(url: string): Db {
  return postgres(url, { onnotice: () => {} })
}
