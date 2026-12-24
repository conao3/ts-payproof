import { MongoClient } from "mongodb"
import * as z from "zod"
import { initializeDatabase, seedDatabase } from "./database.ts"
const config = z
  .object({ MONGODB_URI: z.string().min(1), MONGODB_DB: z.string().min(1) })
  .parse(process.env)
const client = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 15_000 })
try {
  await client.connect()
  const db = client.db(config.MONGODB_DB)
  await initializeDatabase(db)
  await seedDatabase(db)
  console.log("Synthetic suppliers and demo principals are ready")
} finally {
  await client.close().catch(() => {})
}
