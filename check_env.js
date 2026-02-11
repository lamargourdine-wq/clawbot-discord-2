require('dotenv').config();
console.log('DISCORD_TOKEN present?', !!process.env.DISCORD_TOKEN);
console.log('DISCORD_TOKEN len=', (process.env.DISCORD_TOKEN || '').length);
console.log('OPENCLAW_BIN=', process.env.OPENCLAW_BIN || '(missing)');
