-- Mongoose's geo subdocument allows either nullable field to be absent.
ALTER TABLE telemetry DROP CONSTRAINT telemetry_geo_check;
ALTER TABLE telemetry ADD CONSTRAINT telemetry_geo_object_check
  CHECK (geo IS NULL OR jsonb_typeof(geo) = 'object');
