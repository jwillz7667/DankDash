/**
 * Auth-domain errors that need a stable `code` the shared ForbiddenError
 * (always `FORBIDDEN`) cannot carry. Rendered by GlobalExceptionFilter like
 * any other DomainError.
 */
import { DomainError, type ErrorDetails } from '@dankdash/types';

/**
 * 403 MFA_ENROLLMENT_REQUIRED: a privileged principal whose token lacks the
 * `otp` authentication method (H-15). The client must enroll (or log in
 * again with a code) before anything outside the enrollment allowlist works.
 */
export class MfaEnrollmentRequiredError extends DomainError {
  public readonly code = 'MFA_ENROLLMENT_REQUIRED';
  public readonly statusCode = 403;

  constructor(message = 'multi-factor authentication is required for this role') {
    super(message);
  }
}

/** 403 CURRENT_PASSWORD_INVALID: re-authentication for an MFA change failed. */
export class CurrentPasswordInvalidError extends DomainError {
  public readonly code = 'CURRENT_PASSWORD_INVALID';
  public readonly statusCode = 403;

  constructor() {
    super('current password is incorrect');
  }
}

/**
 * 403 with a vendor-access specific code (M-1): the staff membership exists
 * but cannot act yet (invite pending) or the dispensary is not operating.
 */
export class VendorAccessError extends DomainError {
  public readonly code: 'STAFF_INVITE_PENDING' | 'DISPENSARY_UNAVAILABLE' | 'STAFF_ROLE_FORBIDDEN';
  public readonly statusCode = 403;

  constructor(
    code: 'STAFF_INVITE_PENDING' | 'DISPENSARY_UNAVAILABLE' | 'STAFF_ROLE_FORBIDDEN',
    message: string,
    details: ErrorDetails = {},
  ) {
    super(message, details);
    this.code = code;
  }
}
