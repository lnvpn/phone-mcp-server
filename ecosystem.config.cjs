module.exports = {
  apps: [
    {
      name: "phone-mcp",
      cwd: "/var/www/phone-mcp-server",
      script: "dist/server.js",
      instances: 2,
      exec_mode: "cluster",
      max_memory_restart: "300M",
      autorestart: true,
      time: true,
      env: {
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: "4100",
      },
    },
  ],
};
