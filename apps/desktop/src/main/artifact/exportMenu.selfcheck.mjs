#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/exportMenu.selfcheck.mjs
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { exportMenuItemsFor } = await jiti.import('./exportMenu.ts')
let n=0
function ok(c,l){ assert.ok(c,l); n++; console.log('PASS',l) }
let m
m=exportMenuItemsFor({format:'document'}); ok(m.mode==='menu' && m.items[0]==='md' && m.items[1]==='docx','document md>docx')
m=exportMenuItemsFor({format:'word'}); ok(m.mode==='menu' && m.items[0]==='md','word md first')
m=exportMenuItemsFor({format:'spreadsheet'}); ok(m.mode==='menu' && m.items[0]==='csv' && m.items[1]==='xlsx','spreadsheet csv>xlsx')
m=exportMenuItemsFor({format:'sheet'}); ok(m.mode==='menu' && m.items[0]==='csv','sheet csv first')
m=exportMenuItemsFor({format:'deck'}); ok(m.mode==='menu' && m.items[0]==='pdf' && m.items[1]==='pptx','deck pdf>pptx')
m=exportMenuItemsFor({format:'html'}); ok(m.mode==='menu' && m.items[0]==='pdf','html pdf first')
m=exportMenuItemsFor({format:'html', sourcePath:'a.pptx'}); ok(m.items.includes('pdf') && m.items.includes('pptx'),'html pptx lineage pdf>pptx')
m=exportMenuItemsFor({format:'app'}); ok(m.mode==='hidden','app hidden')
m=exportMenuItemsFor({format:'image'}); ok(m.mode==='single','image single')
console.log(`\nALL PASS (${n} assertions)`)
