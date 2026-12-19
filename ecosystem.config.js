module.exports = {
  apps: [
    {
      name: 'tanzindia-helpdesk',
      script: 'server.js',
      cwd: '/opt/helpdesk',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
      },
      env_file: '/opt/helpdesk/.env',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: '/var/log/pm2/helpdesk-error.log',
      out_file: '/var/log/pm2/helpdesk-out.log',
    },
  ],
};
