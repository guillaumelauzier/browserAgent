export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const studyRooms = [
  { id: 'birch', names: ['Birch Room', 'Salle Bouleau'], detail: ['Two seats · quiet study', 'Deux places · étude silencieuse'] },
  { id: 'maple', names: ['Maple Room', 'Salle Érable'], detail: ['Four seats · group study', 'Quatre places · étude en groupe'] },
];

const appointmentTimes = [
  ['09:00', '09:00', '09 h 00'],
  ['11:30', '11:30', '11 h 30'],
  ['14:00', '14:00', '14 h 00'],
];

const workshopSessions = [
  { id: 'wheel', names: ['Wheel Throwing', 'Tournage'], detail: ['Saturday at 10:00 · beginner', 'Samedi à 10 h · initiation'] },
  { id: 'glaze', names: ['Glaze Lab', 'Atelier d’émaux'], detail: ['Sunday at 13:30 · beginner', 'Dimanche à 13 h 30 · initiation'] },
];

const repairCategories = [
  ['lamp', 'Desk lamp', 'Lampe de bureau'],
  ['radio', 'Portable radio', 'Radio portable'],
  ['fan', 'Table fan', 'Ventilateur de table'],
];

const boxes = [
  { id: 'small', names: ['Small Harvest Box', 'Petit panier de saison'], detail: ['For 1–2 people', 'Pour 1 à 2 personnes'] },
  { id: 'family', names: ['Family Harvest Box', 'Panier familial'], detail: ['For 3–4 people', 'Pour 3 à 4 personnes'] },
];

const pickupLocations = [
  ['courtyard', 'Courtyard table', 'Table dans la cour'],
  ['greenhouse', 'Greenhouse counter', 'Comptoir de la serre'],
];

function linkedCards(ctx, cards) {
  return `<div class="cards">${cards.map(([page, title, detail]) => `<section class="card">
    <h2><a href="${ctx.base}/${page}">${ctx.t(...title)}</a></h2>
    <p>${ctx.t(...detail)}</p>
  </section>`).join('')}</div>`;
}

function choices(ctx, items, selected) {
  return items.map(([value, en, fr]) => `<option value="${value}"${selected === value ? ' selected' : ''}>${ctx.t(en, fr)}</option>`).join('');
}

function radioCards(ctx, legend, name, items) {
  return `<fieldset>
    <legend>${legend}</legend>
    ${items.map((item, index) => `<label class="choice">
      <input type="radio" name="${name}" value="${item.id}"${index === 0 ? ' checked required' : ''}>
      <span><strong>${ctx.t(...item.names)}</strong><small>${ctx.t(...item.detail)}</small></span>
    </label>`).join('')}
  </fieldset>`;
}

function form(ctx, action, fields, label, attrs = '') {
  return `<form class="stack" method="post" action="${ctx.base}/${action}"${attrs}>${fields}
    <button class="primary" type="submit">${label}</button>
  </form>`;
}

function records(entries) {
  return `<dl>${entries.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join('')}</dl>`;
}

function missing(ctx, message) {
  return `<p class="empty">${ctx.t(...message)}</p>`;
}

function signInMessage(ctx) {
  return missing(ctx, ['Sign in as a member using the button in the header.', 'Connectez-vous comme membre avec le bouton dans l’en-tête.']);
}

function jump(ctx, page, label) {
  return `<p><a href="${ctx.base}/${page}">${ctx.t(...label)}</a></p>`;
}

function result(ctx, en, fr) {
  return { page: ctx.page, text: ctx.t(en, fr) };
}

function cedar(ctx) {
  const { t, state, page, seeded } = ctx;
  if (page === '') {
    return {
      title: t('Study at Cedar Library', 'Étudier à la bibliothèque Cedar'),
      content: linkedCards(ctx, [
        ['rooms', ['Study rooms', 'Salles d’étude'], ['Choose a room and reserve a time.', 'Choisissez une salle et réservez une heure.']],
        ['reservation', ['Your reservation', 'Votre réservation'], ['Look up your room booking.', 'Consultez votre réservation de salle.']],
      ]),
    };
  }
  if (page === 'rooms') {
    const roomChoices = radioCards(ctx, t('Choose a study room', 'Choisissez une salle d’étude'), 'room', studyRooms);
    const timeLabel = seeded ? '<span class="field-title">' : '<label for="room-time">';
    const timeLabelEnd = seeded ? '</span>' : '</label>';
    return {
      title: t('Study rooms', 'Salles d’étude'),
      content: `<p>${t('Rooms are available for one-hour study sessions today.', 'Les salles sont disponibles pour des séances d’étude d’une heure aujourd’hui.')}</p>
        ${form(ctx, 'book-room', `${roomChoices}
          <div>${timeLabel}${t('Start time', 'Heure de début')}${timeLabelEnd}
            <select id="room-time" name="time">${choices(ctx, appointmentTimes)}</select>
          </div>`, t('Reserve room', 'Réserver la salle'))}
        ${jump(ctx, 'reservation', ['View your reservation', 'Voir votre réservation'])}`,
    };
  }
  const room = studyRooms.find(({ id }) => id === state.reservation?.room);
  const time = appointmentTimes.find(([value]) => value === state.reservation?.time);
  return {
    title: t('Your reservation', 'Votre réservation'),
    content: room
      ? records([
        [t('Confirmation', 'Confirmation'), 'CDR-206'],
        [t('Room', 'Salle'), t(...room.names)],
        [t('Start time', 'Heure de début'), t(time[1], time[2])],
      ])
      : missing(ctx, ['There is no room reservation yet.', 'Vous n’avez pas encore de réservation de salle.']),
  };
}

function harbor(ctx) {
  const { t, state, page, seeded } = ctx;
  if (page === '') {
    return {
      title: t('Ride with Harbor Transit', 'Voyager avec Harbor Transit'),
      content: linkedCards(ctx, [
        ['passes', ['Day passes', 'Titres journaliers'], ['Activate a day pass for local routes.', 'Activez un titre journalier pour les lignes locales.']],
        ['wallet', ['Pass wallet', 'Portefeuille de titres'], ['See whether your pass is ready to use.', 'Vérifiez si votre titre est prêt à être utilisé.']],
      ]),
    };
  }
  if (page === 'passes') {
    return {
      title: t('Day passes', 'Titres journaliers'),
      content: `<p>${t('The local day pass covers ferry and shuttle service throughout the day.', 'Le titre journalier local couvre le traversier et la navette toute la journée.')}</p>
        ${seeded
          ? `<form class="stack" action="${ctx.base}/activate-pass" method="post"><button class="primary" type="button">${t('Activate day pass', 'Activer le titre journalier')}</button></form>`
          : form(ctx, 'activate-pass', '', t('Activate day pass', 'Activer le titre journalier'))}
        ${jump(ctx, 'wallet', ['Open the pass wallet', 'Ouvrir le portefeuille'])}`,
    };
  }
  const weekdayService = seeded && ctx.locale === 'fr' ? 'Dimanche uniquement' : t('Monday through Friday', 'Du lundi au vendredi');
  return {
    title: t('Pass wallet', 'Portefeuille de titres'),
    content: `<section class="card"><h2>${t('Local day pass', 'Titre journalier local')}</h2>
      ${state.pass
        ? records([[t('Status', 'État'), t('Active', 'Actif')], [t('Pass code', 'Code du titre'), 'HT-482']])
        : missing(ctx, ['No active day pass.', 'Aucun titre journalier actif.'])}</section>
      <section class="card"><h2>${t('Shuttle route S2', 'Ligne de navette S2')}</h2>
      <p>${t('S2 runs on weekdays.', 'La navette S2 circule les jours ouvrables.')}</p>
      ${records([[t('Regular service', 'Service régulier'), weekdayService]])}</section>`,
  };
}

function kiln(ctx) {
  const { t, state, page, seeded } = ctx;
  if (page === '') {
    return {
      title: t('Classes at Kiln Workshop', 'Cours à l’atelier Kiln'),
      content: linkedCards(ctx, [
        ['workshops', ['Workshops', 'Ateliers'], ['Browse ceramics classes and save a seat.', 'Découvrez les cours de céramique et réservez une place.']],
        ['enrollment', ['Your enrollment', 'Votre inscription'], ['See the details of your booked class.', 'Consultez les détails de votre cours réservé.']],
      ]),
    };
  }
  if (page === 'workshops') {
    return {
      title: t('Workshops', 'Ateliers'),
      content: state.member
        ? `${form(ctx, 'enroll', radioCards(ctx, t('Choose a class', 'Choisissez un cours'), 'session', workshopSessions), t('Enroll in class', 'S’inscrire au cours'))}
          ${jump(ctx, 'enrollment', ['See your enrollment', 'Voir votre inscription'])}`
        : `<ul>${workshopSessions.map((session) => `<li>${t(...session.names)} · ${t(...session.detail)}</li>`).join('')}</ul>${signInMessage(ctx)}`,
    };
  }
  const session = workshopSessions.find(({ id }) => id === state.enrollment);
  return {
    title: t('Your enrollment', 'Votre inscription'),
    content: `<div class="enrollment-summary${seeded ? ' panel-crop' : ''}">${!state.member
      ? signInMessage(ctx)
      : session
        ? records([
          [t('Class', 'Cours'), t(...session.names)],
          [t('Schedule', 'Horaire'), t(...session.detail)],
          [t('Studio address', 'Adresse de l’atelier'), t('Studio entrance on Ash Lane', 'Entrée de l’atelier, allée Ash')],
        ])
        : missing(ctx, ['You do not have an enrollment yet.', 'Vous n’avez pas encore d’inscription.'])}</div>`,
  };
}

function ticketsList(ctx) {
  const { t, state, seeded } = ctx;
  const previous = {
    code: 'LR-104',
    category: 'lamp',
    status: seeded && ctx.locale === 'fr' ? 'Annulé' : t('Received', 'Reçu'),
    summary: t('The intake team has received this request.', 'L’équipe a reçu cette demande.'),
  };
  const tickets = state.ticket
    ? [{ code: 'LR-207', category: state.ticket, status: t('Received', 'Reçu') }, previous]
    : [previous];
  return tickets.map(({ code, category, status, summary }) => {
    const item = repairCategories.find(([id]) => id === category);
    return `<section class="card">
      <h2>${t('Ticket', 'Dossier')} ${code}</h2>
      ${summary ? `<p>${summary}</p>` : ''}
      ${records([[t('Item', 'Appareil'), t(item[1], item[2])], [t('Status', 'État'), status]])}
    </section>`;
  }).join('');
}

function lumen(ctx) {
  const { t, page, seeded } = ctx;
  if (page === '') {
    return {
      title: t('Small appliance repairs', 'Réparation de petits appareils'),
      content: linkedCards(ctx, [
        ['estimate', ['Request an assessment', 'Demander une évaluation'], ['Tell the repair desk what kind of appliance needs attention.', 'Indiquez au comptoir le type d’appareil à examiner.']],
        ['tickets', ['Repair tickets', 'Dossiers de réparation'], ['Review your requests and their current status.', 'Consultez vos demandes et leur état actuel.']],
      ]),
    };
  }
  if (page === 'estimate') {
    return {
      title: t('Request an assessment', 'Demander une évaluation'),
      content: `<p>${t('The repair desk will check your item and prepare an assessment.', 'Le comptoir examinera votre appareil et préparera une évaluation.')}</p>
        ${form(ctx, 'request-repair', `<div><label for="appliance">${t('Appliance', 'Appareil')}</label>
          <select id="appliance" name="category">${choices(ctx, repairCategories)}</select></div>`,
          t('Send request', 'Envoyer la demande'), seeded ? ' data-compact="secondary"' : '')}
        ${jump(ctx, 'tickets', ['View repair tickets', 'Voir les dossiers de réparation'])}`,
    };
  }
  return { title: t('Repair tickets', 'Dossiers de réparation'), content: ticketsList(ctx) };
}

function meadow(ctx) {
  const { t, state, page } = ctx;
  if (page === '') {
    return {
      title: t('Seasonal boxes from Meadow Market', 'Paniers de saison de Meadow Market'),
      content: linkedCards(ctx, [
        ['box', ['Produce boxes', 'Paniers de légumes'], ['Choose a size for this week’s produce box.', 'Choisissez la taille du panier de légumes de la semaine.']],
        ['pickup', ['Pickup', 'Collecte'], ['Review your box and choose a collection point.', 'Consultez votre panier et choisissez un lieu de collecte.']],
      ]),
    };
  }
  if (page === 'box') {
    return {
      title: t('Produce boxes', 'Paniers de légumes'),
      content: state.member
        ? `<p>${t('You can change your box size and keep your collection point.', 'Vous pouvez modifier la taille de votre panier et conserver votre lieu de collecte.')}</p>
          ${form(ctx, 'reserve-box', radioCards(ctx, t('Choose your box', 'Choisissez votre panier'), 'box', boxes), t('Reserve box', 'Réserver le panier'))}
          ${jump(ctx, 'pickup', ['See pickup details', 'Voir les détails de collecte'])}`
        : `<ul>${boxes.map((box) => `<li>${t(...box.names)} · ${t(...box.detail)}</li>`).join('')}</ul>${signInMessage(ctx)}`,
    };
  }
  const selectedBox = boxes.find(({ id }) => id === state.box);
  const location = pickupLocations.find(([id]) => id === state.pickup);
  return {
    title: t('Pickup', 'Collecte'),
    content: !state.member
      ? signInMessage(ctx)
      : selectedBox
        ? `${records([[t('Reserved box', 'Panier réservé'), t(...selectedBox.names)],
          [t('Current collection point', 'Lieu de collecte actuel'), t(location[1], location[2])]])}
          ${form(ctx, 'update-pickup', `<div><label for="pickup-point">${t('Collection point', 'Lieu de collecte')}</label>
            <select id="pickup-point" name="location">${choices(ctx, pickupLocations, state.pickup)}</select></div>`,
          t('Save collection point', 'Enregistrer le lieu de collecte'))}`
        : missing(ctx, ['Reserve a produce box to choose a pickup point.', 'Réservez un panier de légumes pour choisir un lieu de collecte.']),
  };
}

export const SITE_PAGES = {
  'cedar-library': cedar,
  'harbor-transit': harbor,
  'kiln-workshop': kiln,
  'lumen-repairs': lumen,
  'meadow-market': meadow,
};

export function applyAction(ctx, action, fields) {
  const { state, seeded } = ctx;
  const value = (name) => fields.get(name);
  if (action === 'book-room') {
    ctx.page = 'rooms';
    if (!studyRooms.some(({ id }) => id === value('room')) || !appointmentTimes.some(([time]) => time === value('time'))) {
      return result(ctx, 'Choose a room and a start time.', 'Choisissez une salle et une heure de début.');
    }
    if (!seeded) {
      state.reservation = { room: value('room'), time: value('time') };
    }
    return result(ctx, 'Room reserved. Confirmation CDR-206.', 'Salle réservée. Confirmation CDR-206.');
  }
  if (action === 'activate-pass') {
    state.pass = true;
    ctx.page = 'passes';
    return result(ctx, 'Day pass activated.', 'Titre journalier activé.');
  }
  if (action === 'enroll') {
    ctx.page = 'workshops';
    if (!state.member || !workshopSessions.some(({ id }) => id === value('session'))) {
      return result(ctx, 'Sign in and choose a class.', 'Connectez-vous et choisissez un cours.');
    }
    state.enrollment = seeded && value('session') === 'glaze' ? 'wheel' : value('session');
    return result(ctx, 'Enrollment saved.', 'Inscription enregistrée.');
  }
  if (action === 'request-repair') {
    ctx.page = 'estimate';
    if (!repairCategories.some(([id]) => id === value('category'))) {
      return result(ctx, 'Select an appliance.', 'Choisissez un appareil.');
    }
    state.ticket = value('category');
    return result(ctx, 'Request received. Your ticket is LR-207.', 'Demande reçue. Votre dossier est le LR-207.');
  }
  if (action === 'reserve-box') {
    ctx.page = 'box';
    if (!state.member || !boxes.some(({ id }) => id === value('box'))) {
      return result(ctx, 'Sign in and choose a box.', 'Connectez-vous et choisissez un panier.');
    }
    if (seeded && state.box && state.box !== value('box')) {
      state.pickup = 'courtyard';
    }
    state.box = value('box');
    state.pickup ??= 'courtyard';
    return result(ctx, 'Your box is reserved.', 'Votre panier est réservé.');
  }
  if (action === 'update-pickup') {
    ctx.page = 'pickup';
    if (!state.member || !state.box || !pickupLocations.some(([id]) => id === value('location'))) {
      return result(ctx, 'Reserve a box and choose a collection point.', 'Réservez un panier et choisissez un lieu de collecte.');
    }
    state.pickup = value('location');
    return {
      ...result(ctx, 'Collection point saved.', 'Lieu de collecte enregistré.'),
      hideAnnouncement: seeded,
    };
  }
  throw new Error('Unsupported action.');
}
