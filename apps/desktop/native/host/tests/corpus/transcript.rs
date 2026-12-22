use super::{examples::*, *};

pub(super) struct Pair {
    main: Conversation,
    worker: Conversation,
}

impl Pair {
    pub(super) fn new() -> Self {
        Self {
            main: fresh(),
            worker: fresh(),
        }
    }

    pub(super) fn ends(&mut self, from: Endpoint) -> (&mut Conversation, &mut Conversation) {
        match from {
            Endpoint::Main => (&mut self.main, &mut self.worker),
            Endpoint::Worker => (&mut self.worker, &mut self.main),
        }
    }

    pub(super) fn deliver(&mut self, name: &str, from: Endpoint, r: &Record) {
        let (sender, receiver) = self.ends(from);
        if r.serial.is_some() {
            assert_eq!(r.serial, sender.next_serial(from), "{name}");
            assert_eq!(r.seen, Some(sender.seen(from)), "{name}");
        }
        assert_eq!(
            sender.apply_sent(from, r),
            Outcome::Deliver,
            "sending {name}"
        );
        assert_eq!(
            receiver.apply(from, r),
            Outcome::Deliver,
            "receiving {name}"
        );
    }

    pub(super) fn assert_closed(&self) {
        for end in [&self.main, &self.worker] {
            assert_eq!(end.terminal(), Some(Violation::Closed));
        }
    }
}

struct Transcript {
    pair: Pair,
    rows: Vec<Example>,
}

impl Transcript {
    fn send(&mut self, name: &str, message: impl Into<Message>) {
        let message = message.into();
        let from = message.kind().sender().unwrap();
        let (sender, _) = self.pair.ends(from);
        let record = record(sender, from, message);
        self.pair.deliver(name, from, &record);
        self.rows.push(Example {
            name: name.into(),
            from,
            record,
        });
    }

    fn quote(&mut self, label: &str, stage: Stage, request: U, reservation: U) -> (Planned, Grant) {
        let p = planned(&stage, request);
        let g = grant(&p, bytes(&p, vec![reservation]));
        self.send(&format!("stage.{label}"), stage);
        self.send(&format!("planned.{label}"), p.clone());
        self.send(&format!("grant.{label}"), g.clone());
        (p, g)
    }

    fn retire_fixed(&mut self, label: &str, g: &Grant) {
        self.send(
            &format!("retired.{label}"),
            Retired {
                scope: g.scope,
                credits: vec![],
                fixed_reservations: vec![g.fixed_reservation],
            },
        );
    }

    fn publish(&mut self, label: &str, pic: &Picture) {
        self.send(&format!("picture.{label}"), pic.clone());
        self.send(&format!("release.{label}"), release(pic));
    }
}

pub(super) fn conversation() -> Vec<Example> {
    let mut t = Transcript {
        pair: Pair::new(),
        rows: vec![],
    };
    t.send("hello.viewer", offer());
    t.send(
        "helloAck.planes",
        t.pair.worker.agreement().unwrap().clone(),
    );

    let (first, binding) = t.quote("first", stage(1), U(1), U(61));
    let active = ready(&first, &binding);
    t.send("ready.first", active.clone());
    let start = observe(active.scope, 1);
    t.send("observe.first", start.clone());
    let q = capacity(&first);
    t.send("capacity.foreground", q.clone());
    t.send("capacityAnswer.granted", answer(&q));
    t.publish("first", &picture(&active, &start));
    let next = observe(active.scope, 2);
    t.send("observe.next", next.clone());
    let last = picture(&active, &next);
    t.publish("next", &last);

    let (second, replacement) = t.quote("replacement", stage(2), U(q.request.0 + 1), U(62));
    let retired = retire_credits(active.scope);
    let credits = U(retired.credits.len() as u64);
    t.send("retired.decoders", retired);
    t.retire_fixed("first", &binding);
    let mut end = ended(&first, Reason::Replaced, Some(&last));
    let frames = next.sequence;
    end.final_counters = Counters {
        scheduling: Scheduling {
            observations_accepted: frames,
            dispatched: frames,
            completed: frames,
            published: frames,
            first_observation_us: Some(U(1)),
            first_dispatch_us: Some(U(2)),
            first_completion_us: Some(U(3)),
            first_publication_us: Some(U(6)),
            ..Default::default()
        },
        decoder: DecoderCounters {
            opens: credits,
            closes: credits,
            peak_owners: credits,
            ..Default::default()
        },
        capacity_requests: U(1),
        credits_granted: credits,
        credits_retired: credits,
        output_copies: frames,
        published: frames,
        released: frames,
        peak_outstanding_leases: U(1),
        ..Default::default()
    };
    t.send("ended.replaced", end);
    t.send("ready.replacement", ready(&second, &replacement));

    let park = Park {
        command: U(1),
        target: ParkTarget::Scope(second.scope),
    };
    t.send("park.scope", park.clone());
    t.retire_fixed("replacement", &replacement);
    t.send("ended.parked", ended(&second, Reason::Parked, None));
    t.send(
        "parked.receipt",
        t.pair.worker.park_receipt(park.command).unwrap(),
    );
    t.send("shutdown.complete", shutdown());
    t.send("bye.complete", bye(Some(second.scope.session)));
    t.pair.assert_closed();
    t.rows
}
