import pg from "../../node_modules/pg/lib/index.js";
const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
try { await pool.query("UPDATE cookie_catalog.services SET base_price_kopecks=12000 WHERE id=$1::uuid",[process.env.SERVICE_ID]); }
finally { await pool.end(); }
