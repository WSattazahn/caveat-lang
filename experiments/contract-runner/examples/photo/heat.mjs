// Photo finish. One instance handles exactly one race.
export class Heat {
  constructor() {
    this.clock = null;
    this.photo = null;
    this.decision = null;
    this.revision = 0;
  }

  view(result = 'start') {
    const d = this.decision;
    return {
      result,
      status: d ? (d.open ? 'review' : 'official') : 'pending',
      winner: d?.winner ?? null,
      revision: this.revision,
      points: d && !d.open ? 10 : 0,
      grounds: d ? [...d.grounds] : []
    };
  }

  send(event) {
    switch (event) {
      case 'clock_jade':
      case 'clock_ember':
      case 'photo_jade':
      case 'photo_ember': {
        const [source, winner] = event.split('_');
        if (this[source]) return this.view('duplicate');
        this[source] = {winner, live:true, id:source};
        break;
      }
      case 'void_clock':
      case 'void_photo': {
        const source = event.slice(5);
        const reading = this[source];
        if (!reading?.live) return this.view('not_live');
        reading.live = false;
        if (this.decision?.grounds.includes(reading.id)) this.decision.open = true;
        break;
      }
      case 'restore_photo': {
        if (!this.photo || this.photo.live) return this.view('not_withdrawn');
        if (this.photo.id !== 'photo') return this.view('audit_used');
        this.photo = {winner:this.photo.winner, live:true, id:'photo@2'};
        break;
      }
      case 'publish': {
        if (this.decision && !this.decision.open) return this.view('already_official');
        const basis = this.photo?.live ? this.photo : this.clock;
        if (!basis?.live) return this.view('no_evidence');
        const grounds = basis.id === 'photo@2' ? ['audit', basis.id] : [basis.id];
        this.decision = {winner:basis.winner, grounds, open:false};
        this.revision++;
        break;
      }
      default: throw new Error('Unknown event '+event);
    }
    return this.view('ok');
  }
}

export function run(events) {
  const heat = new Heat();
  return [heat.view(), ...events.map(e=>heat.send(e))];
}
