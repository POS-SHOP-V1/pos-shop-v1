#!/bin/sh
# รันชุดทดสอบตรรกะข้อมูล (ไม่ต้องใช้เบราว์เซอร์/Supabase จริง): sh tests/run.sh   (ต้องมี Node 18+)
# คัดลอก src/ ไปโฟลเดอร์ชั่วคราว แล้วสลับ idb.js / supabase.js เป็นตัวจำลองในหน่วยความจำ
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"; TMP="$(mktemp -d)"
cp -r "$HERE/../src" "$TMP/src"
cp "$HERE/mock-idb.js" "$TMP/src/data/idb.js"; cp "$HERE/mock-supabase.js" "$TMP/src/data/supabase.js"
cp "$HERE/pull.test.mjs" "$HERE/sync.test.mjs" "$TMP/"
echo '{"type":"module"}' > "$TMP/package.json"
cd "$TMP" && node pull.test.mjs && node sync.test.mjs
