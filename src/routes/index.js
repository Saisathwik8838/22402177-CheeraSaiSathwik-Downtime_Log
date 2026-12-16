import authRoutes from './auth.js';
import bootstrapRoutes from './bootstrap.js';
import feedRoutes from './feed.js';
import healthRoutes from './health.js';
import reportRoutes from './reports.js';
import stopRoutes from './stops.js';

export async function registerRoutes(app) {
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(bootstrapRoutes);
  await app.register(feedRoutes);
  await app.register(stopRoutes);
  await app.register(reportRoutes);
}
