-- 1025: what each chat's author has already seen of the Agent, so the chat's dot goes once they
-- opened it (spec 62.6).
--
-- `read_news` names the last answer or question the author had on the screen: the turn's id, or
-- "turn/form" for a turn that waits for them. The chat is unread while its last turn has another
-- one. What is there before the update counts as read: nobody comes back to a list full of dots.

alter table agent_session add column read_news text;

update agent_session s
  set read_news = (
    select case
        when t.state = 'waiting' then t.id::text || '/' || coalesce(t.wait ->> 'formId', 'wait')
        else t.id::text
      end
    from agent_turn t
    where t.session_id = s.id
    order by t.state in ('working', 'waiting') desc, t.created_at desc
    limit 1
  );
