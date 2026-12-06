-- #285-D: immutable conditions captured during Booking creation.
-- No defaults, backfill or dependency on live policy storage.

CREATE TABLE cookie_booking.booking_policy_snapshots (
  tenant_id uuid NOT NULL,
  booking_id uuid NOT NULL,

  cancel_cutoff_minutes integer
    CHECK (cancel_cutoff_minutes >= 0),

  reschedule_cutoff_minutes integer
    CHECK (reschedule_cutoff_minutes >= 0),

  PRIMARY KEY (tenant_id, booking_id),

  FOREIGN KEY (tenant_id, booking_id)
    REFERENCES cookie_booking.bookings (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE FUNCTION cookie_booking.reject_policy_snapshot_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Booking policy snapshot is immutable'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER booking_policy_snapshot_immutable
BEFORE UPDATE ON cookie_booking.booking_policy_snapshots
FOR EACH ROW
EXECUTE FUNCTION cookie_booking.reject_policy_snapshot_update();
