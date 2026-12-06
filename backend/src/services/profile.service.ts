import fs from 'fs';
import path from 'path';
import { HeartRateZone, UserHRProfile } from '../types';
import logger from '../logger';
import { dataDir } from './database.service';

/**
 * The legacy HR profile file. backend/config.json in dev and Docker; in a packaged Electron
 * build that path lies inside app.asar (read-only, and the file is not packaged), so there it
 * sits next to the database instead. Before, a packaged build never read it and logged an
 * error on every profile save.
 */
const configFile = __dirname.includes('app.asar')
  ? path.join(dataDir, 'config.json')
  : path.join(__dirname, '../../config.json');

// Default HR Zone Calculation based on LTHR
export const calculateDefaultZones = (lthr: number, maxHr: number): UserHRProfile['zones'] => {
  return {
    z1: { min: 0, max: Math.round(lthr * 0.65) },
    z2: { min: Math.round(lthr * 0.65) + 1, max: Math.round(lthr * 0.80) },
    z3: { min: Math.round(lthr * 0.80) + 1, max: Math.round(lthr * 0.89) },
    z4: { min: Math.round(lthr * 0.89) + 1, max: lthr },
    z5: { min: lthr + 1, max: maxHr }
  };
};

export const loadProfile = (): UserHRProfile => {
  const defaultProfile: UserHRProfile = {
    maxHr: 190,
    lthr: 165,
    zones: calculateDefaultZones(165, 190),
    hasCustomOverrides: false,
    lastUpdated: new Date().toISOString()
  };

  try {
    if (fs.existsSync(configFile)) {
      const data = fs.readFileSync(configFile, 'utf-8');
      return JSON.parse(data);
    }
  } catch (error) {
    logger.error(`Error reading profile config, using defaults: ${(error as Error)?.message ?? error}`);
  }
  return defaultProfile;
};

export const saveProfile = (profile: UserHRProfile): void => {
  try {
    fs.writeFileSync(configFile, JSON.stringify(profile, null, 2), 'utf-8');
  } catch (error) {
    logger.error(`Error saving profile config: ${(error as Error)?.message ?? error}`);
  }
};
