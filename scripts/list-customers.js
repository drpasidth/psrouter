'use strict';

// Prints customers and leads from the PSRouter database.
// Usage: npm run customers

const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { openStore } = require('../src/store');

const file = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'psrouter.db');
const db = openStore(file);

console.log(`Database: ${file}\n`);
console.log('Customers (keys are never printed, only the first 8 characters):');
console.table(db.listCustomers());
console.log('Leads:');
console.table(db.listLeads());
db.close();
