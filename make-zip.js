const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// 1. Copy files to a clean temporary folder
const tempDir = path.resolve('..', 'soundverse_clean_copy');
if (fs.existsSync(tempDir)) {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
fs.mkdirSync(tempDir, { recursive: true });

// Copy all files including .env, package.json, src, public, tests, data, etc.
const items = fs.readdirSync('.');
for (const item of items) {
  if (item === 'node_modules' || item === '.git' || item.endsWith('.zip')) continue;
  fs.cpSync(item, path.join(tempDir, item), { recursive: true });
}

// 2. Compress the clean folder
const zipDest = path.resolve('soundverse_all_files.zip');
if (fs.existsSync(zipDest)) fs.unlinkSync(zipDest);

const psCmd = 'Compress-Archive -Path "' + tempDir + '\\*" -DestinationPath "' + zipDest + '" -Force';
execSync('powershell -Command "' + psCmd + '"', { stdio: 'inherit' });

// 3. Remove temp directory
fs.rmSync(tempDir, { recursive: true, force: true });

const stat = fs.statSync(zipDest);
console.log('COMPLETE_ARCHIVE_SUCCESS: Created', zipDest, (stat.size / 1024).toFixed(1), 'KB');
