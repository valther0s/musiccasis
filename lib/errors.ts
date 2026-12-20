export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, body: unknown) {
    super(typeof body === "object" && body && "error" in body ? String((body as { error: unknown }).error) : "ApiError");
    this.status = status;
    this.body = body;
  }
}

export class BadRequestError extends Error {}

export class RoomClosedError extends Error {
  reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export class RoomNotFoundError extends Error {}

export class GuestJoinRequiredError extends Error {}

export class StaffRequiredError extends Error {}

export class BusyError extends Error {}
