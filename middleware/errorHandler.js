import { errorResponse } from '../shared/responses/responseEnvelope.js';

export default function errorHandler(err, req, res, next) {
  let status = err?.statusCode || err?.status || 500;
  let code = err?.code || 'INTERNAL_ERROR';
  let expose = Boolean(err?.expose) || status < 500;
  let message = err?.message || 'Request failed';

  if (err?.name === 'MulterError') {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    code = err.code || 'UPLOAD_ERROR';
    expose = true;
    if (err.code === 'LIMIT_FILE_SIZE') {
      message = 'Uploaded file exceeds the maximum allowed size limit.';
    }
  } else if (typeof err?.message === 'string' && err.message.startsWith('CORS policy blocked origin')) {
    status = 403;
    code = 'CORS_BLOCKED';
    expose = true;
  }

  const requestId = req?.requestId;

  const isZodLike = err?.name === 'ZodError' || err?.issues;
  const details = err?.details || (isZodLike ? err?.flatten?.() : undefined);

  const safeMessage = expose ? message || 'Request failed' : 'Internal Server Error';

  if (status >= 500) {
    console.error('[ERROR]', {
      message: err?.message,
      code,
      status,
      path: req?.originalUrl,
      requestId,
    });
  }

  if (res.headersSent) {
    return next(err);
  }

  const retryAfterSec = Number(err?.retryAfterSeconds ?? err?.details?.retryAfterSeconds);
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    res.setHeader('Retry-After', String(Math.ceil(retryAfterSec)));
  }

  const payload = {
    ok: false,
    ...errorResponse({
      message: safeMessage,
      code,
      details: details ? { ...details } : undefined,
      requestId,
    }),
  };

  res.status(status).json(payload);
}
