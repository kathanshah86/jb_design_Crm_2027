-- ============================================================
-- 061_shared_company_workspace.sql — Shared single-company workspace
--
-- Instead of isolating every new signup into a brand-new empty
-- account, attach every new user after the first to the primary
-- company account as an 'agent' so all team members see the same
-- contacts, conversations, messages, templates, and automations.
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_full_name TEXT;
  v_account_id UUID;
  v_role account_role_enum;
BEGIN
  v_full_name := COALESCE(NEW.raw_user_meta_data->>'full_name', '');

  SELECT id INTO v_account_id
  FROM public.accounts
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_account_id IS NULL THEN
    INSERT INTO public.accounts (name, owner_user_id)
    VALUES (COALESCE(NULLIF(v_full_name, ''), NEW.email, 'My account'), NEW.id)
    RETURNING id INTO v_account_id;
    v_role := 'owner';
  ELSE
    v_role := 'agent';
  END IF;

  INSERT INTO public.profiles (user_id, full_name, email, account_id, account_role)
  VALUES (NEW.id, v_full_name, NEW.email, v_account_id, v_role);

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Failed to bootstrap account/profile for user %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.handle_new_user() OWNER TO postgres;
