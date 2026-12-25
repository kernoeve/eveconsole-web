export interface Bindings {
  DB: D1Database;
  IMAGES: R2Bucket;
  SERVICE_VERSION: string;
  API_HOST: string;
  IMAGE_HOST: string;
  /** The EVE application sign-in tokens must be issued to. Public, like the app's own. */
  EVE_CLIENT_ID: string;
  /** The admin calls. Unset, they answer 404. */
  ADMIN_TOKEN?: string;
  MAX_IMAGE_BYTES: string;
  MAX_STORED_BYTES: string;
  MAX_UPLOADS_PER_DAY: string;
  MAX_EXPIRES_IN_DAYS: string;
  MAX_COMMENT_LENGTH: string;
  MAX_COMMENT_LINKS: string;
  MAX_ARTICLE_LENGTH: string;
  MAX_FIT_LENGTH: string;
  MAX_LAYOUT_LENGTH: string;
  MAX_COMMENTS_PER_DAY: string;
  MAX_DOCUMENTS_PER_DAY: string;
  MAX_EDITS_PER_DAY: string;
  MAX_REPORTS_PER_DAY: string;
  PRESENCE_SECONDS: string;
}

export interface Caller {
  characterId: number;
  characterName: string;
  keyHash: string;
}

export interface AppEnv {
  Bindings: Bindings;
  Variables: { caller: Caller };
}

export interface Limits {
  maxImageBytes: number;
  maxStoredBytes: number;
  maxUploadsPerDay: number;
  maxExpiresInDays: number;
  maxCommentLength: number;
  maxCommentLinks: number;
  maxArticleLength: number;
  maxFitLength: number;
  maxLayoutLength: number;
  maxCommentsPerDay: number;
  maxDocumentsPerDay: number;
  maxEditsPerDay: number;
  maxReportsPerDay: number;
}

export function limits(env: Bindings): Limits {
  return {
    maxImageBytes: Number(env.MAX_IMAGE_BYTES),
    maxStoredBytes: Number(env.MAX_STORED_BYTES),
    maxUploadsPerDay: Number(env.MAX_UPLOADS_PER_DAY),
    maxExpiresInDays: Number(env.MAX_EXPIRES_IN_DAYS),
    maxCommentLength: Number(env.MAX_COMMENT_LENGTH),
    maxCommentLinks: Number(env.MAX_COMMENT_LINKS),
    maxArticleLength: Number(env.MAX_ARTICLE_LENGTH),
    maxFitLength: Number(env.MAX_FIT_LENGTH),
    maxLayoutLength: Number(env.MAX_LAYOUT_LENGTH),
    maxCommentsPerDay: Number(env.MAX_COMMENTS_PER_DAY),
    maxDocumentsPerDay: Number(env.MAX_DOCUMENTS_PER_DAY),
    maxEditsPerDay: Number(env.MAX_EDITS_PER_DAY),
    maxReportsPerDay: Number(env.MAX_REPORTS_PER_DAY),
  };
}
