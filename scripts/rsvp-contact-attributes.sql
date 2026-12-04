-- Account-specific compatibility guard. The shared contacts.custom_fields
-- column remains available to all other accounts.
CREATE OR REPLACE FUNCTION public.rsvp_contact_attribute_name(field_name text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(
    '{"checkindate":"Check In Date","checkoutdate":"Check Out Date","hotelname":"Hotel Name","location":"Location","cartime":"Car Time","droplocation":"Drop Location","departuredate":"Departure Date","person":"Person","simissue":"Sim Issue","contactperson":"Contact person","link":"Link","source":"source","":"Unnamed Field"}'::jsonb
      ->> lower(regexp_replace(btrim(field_name), '[[:space:]_–—-]+', '', 'g')),
    regexp_replace(btrim(field_name), '[[:space:]]+', ' ', 'g'));
$$;

CREATE OR REPLACE FUNCTION public.rsvp_contact_field_object(fields jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF fields IS NULL OR fields = 'null'::jsonb THEN RETURN '{}'::jsonb; END IF;
  IF jsonb_typeof(fields) = 'string' THEN fields := (fields #>> '{}')::jsonb; END IF;
  IF jsonb_typeof(fields) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Contact attributes must be a JSON object' USING ERRCODE = '22023';
  END IF;
  RETURN fields;
END;
$$;

CREATE OR REPLACE FUNCTION public.rsvp_merge_contact_attributes(attrs jsonb, legacy jsonb, previous jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  item record;
  field_name text;
  changed boolean;
  chosen_changes jsonb := '{}'::jsonb;
  merged jsonb := '{}'::jsonb;
BEGIN
  attrs := public.rsvp_contact_field_object(attrs);
  legacy := public.rsvp_contact_field_object(legacy);
  FOR item IN SELECT key,value FROM jsonb_each(attrs) UNION ALL SELECT key,value FROM jsonb_each(legacy) LOOP
    field_name := public.rsvp_contact_attribute_name(item.key);
    changed := previous IS NULL OR NOT EXISTS (
      SELECT 1 FROM jsonb_each(public.rsvp_contact_field_object(previous)) p
      WHERE public.rsvp_contact_attribute_name(p.key) = field_name AND p.value = item.value
    );
    IF merged ? field_name AND merged->field_name IS DISTINCT FROM item.value THEN
      IF changed = (chosen_changes->>field_name)::boolean THEN
        RAISE EXCEPTION 'Conflicting values for contact attribute "%". Submit one value in attributes.', field_name
          USING ERRCODE = '22023';
      END IF;
      -- Old API versions mirror old and edited aliases together. A single
      -- changed value wins over the unchanged value from the old contact.
      IF NOT changed THEN CONTINUE; END IF;
    END IF;
    merged := merged || jsonb_build_object(field_name,item.value);
    chosen_changes := chosen_changes || jsonb_build_object(field_name,
      changed OR COALESCE((chosen_changes->>field_name)::boolean,false));
  END LOOP;
  RETURN merged;
END;
$$;

CREATE OR REPLACE FUNCTION public.rsvp_contact_attributes_only()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    previous := public.rsvp_contact_field_object(OLD.attributes) || public.rsvp_contact_field_object(OLD.custom_fields);
  END IF;
  NEW.attributes := public.rsvp_merge_contact_attributes(NEW.attributes,NEW.custom_fields,previous);
  NEW.custom_fields := '{}'::jsonb;
  RETURN NEW;
END;
$$;

-- Install this last, inside the account cleanup transaction.
CREATE OR REPLACE FUNCTION public.rsvp_contact_column_name()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.label := public.rsvp_contact_attribute_name(NEW.label);
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text || ':contact-columns',0));
  IF NEW.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM public.columns c WHERE c.user_id=NEW.user_id AND c.company_id=NEW.company_id
      AND c.id IS DISTINCT FROM NEW.id AND c.deleted_at IS NULL
      AND lower(regexp_replace(c.label,'[[:space:]_–—-]+','','g')) =
          lower(regexp_replace(NEW.label,'[[:space:]_–—-]+','','g'))
  ) THEN
    RAISE EXCEPTION 'A contact column already exists for attribute "%"',NEW.label USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END;
$$;

-- TRIGGER INSTALL
DROP TRIGGER IF EXISTS rsvp_contact_attributes_only ON public.contacts;
CREATE TRIGGER rsvp_contact_attributes_only
BEFORE INSERT OR UPDATE OF attributes,custom_fields,user_id,company_id ON public.contacts
FOR EACH ROW WHEN (
  NEW.user_id = 'b673e9ea-51ad-4b44-887f-8ae9abec078e'::uuid AND
  NEW.company_id = '290a584d-2ec0-4846-bdeb-a2d93670fa5e'::uuid
)
EXECUTE FUNCTION public.rsvp_contact_attributes_only();

DROP TRIGGER IF EXISTS rsvp_contact_column_name ON public.columns;
CREATE TRIGGER rsvp_contact_column_name
BEFORE INSERT OR UPDATE OF label,deleted_at,user_id,company_id ON public.columns
FOR EACH ROW WHEN (
  NEW.user_id = 'b673e9ea-51ad-4b44-887f-8ae9abec078e'::uuid AND
  NEW.company_id = '290a584d-2ec0-4846-bdeb-a2d93670fa5e'::uuid
)
EXECUTE FUNCTION public.rsvp_contact_column_name();
