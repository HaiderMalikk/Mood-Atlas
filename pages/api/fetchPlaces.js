import axios from 'axios';
import { isIP } from 'node:net';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

export default async function handler(req, res) {
  const { lat, lng, radius, gonow } = req.query; // Get parameters

  if (!lat || !lng || !radius) {
    return res.status(400).json({ error: 'Missing required parameters (lat, lng, radius).' });
  }

  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return res.status(503).json({ error: 'Place search is temporarily unavailable.' });
  }

  const clientIp = process.env.VERCEL === '1'
    ? req.headers?.['x-real-ip']
    : req.socket?.remoteAddress;
  if (typeof clientIp !== 'string' || !isIP(clientIp)) {
    return res.status(503).json({ error: 'Place search is temporarily unavailable.' });
  }

  try {
    const redis = Redis.fromEnv();
    const clientLimit = new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(45, '1 m'),
      prefix: 'places:client',
      timeout: 2000,
    });
    const globalLimit = new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(900, '1 h'),
      prefix: 'places:global',
      timeout: 2000,
    });

    for (const [limiter, identifier] of [[clientLimit, clientIp], [globalLimit, 'all']]) {
      const result = await limiter.limit(identifier);
      if (result.reason === 'timeout') {
        return res.status(503).json({ error: 'Place search is temporarily unavailable.' });
      }
      if (!result.success) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((result.reset - Date.now()) / 1000))));
        return res.status(429).json({ error: 'Too many place searches. Please try again later.' });
      }
    }
  } catch (error) {
    console.error('Place search rate limiter unavailable:', error.message);
    return res.status(503).json({ error: 'Place search is temporarily unavailable.' });
  }

  try {
    const url = 'https://places.googleapis.com/v1/places:searchNearby';
    const fields = [
      'places.id',
      'places.displayName',
      'places.location',
      'places.formattedAddress',
      'places.types',
      'places.rating',
      'places.photos',
    ];
    if (gonow === 'true') fields.push('places.currentOpeningHours');

    const response = await axios.post(
      url,
      {
        maxResultCount: 20, // Limit results (20 is the max anyway using a higher number still limits it to 20 per call)
        locationRestriction: {
          circle: {
            center: { latitude: parseFloat(lat), longitude: parseFloat(lng) },
            radius: parseInt(radius), // Convert radius to integer
          },
        },
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': process.env.MY_SECRET_GOOGLE_MAPS_API_KEY, // Use secure env variable
          'X-Goog-FieldMask': fields.join(','),
        },
      }
    );

    res.status(200).json(response.data);
  } catch (error) {
    console.error('Error fetching places:', error.response?.data || error.message);
    res.status(500).json({ error: 'Failed to fetch places from API.' });
  }
}
