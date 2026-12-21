/**
 * Starter posts: the first posts every community shows, so a new community
 * never looks empty. Seeded once into the database (communities.starter.js),
 * after which they are ordinary posts: members can vote, comment, report.
 *
 *   key     stable id; the app also uses it to find the bundled photo
 *   author  username of a starter author account (made on first seed)
 *   image   name of the photo bundled in the app (assets/home/<image>.jpg), or ''
 *   score   starting score; real votes are added on top (post.baseScore)
 */
module.exports = [
  {
    key: 'p-kk-1',
    community: 'kedarkantha-club',
    author: 'arjun_treks',
    hoursAgo: 5,
    flair: 'Trek Report',
    title: 'Summited Kedarkantha last weekend: my honest 6-day breakdown',
    body: 'Batch of 14, minus 12°C at base camp and easily the best sunrise of my life. Juda ka Talab was frozen solid.\n\nDay 1: Sankri to Juda ka Talab, easy 4 km.\nDay 2: on to Kedarkantha base, steady climb.\nDay 3: summit push at 2 am, about 6 hours round trip.\n\nCarry gaiters. The trail turns slippery after 3 am.',
    score: 842,
    comments: [
      {
        author: 'meera.wanders',
        hoursAgo: 4,
        text: 'This is the report I needed. Did you rent microspikes or carry your own?',
      },
      {
        author: 'arjun_treks',
        hoursAgo: 4,
        text: 'Rented at Sankri for ₹200 a day. Worth every rupee on summit day.',
      },
      {
        author: 'pahadi_priya',
        hoursAgo: 3,
        text: 'That sunrise photo, though. Booking my December batch right now.',
      },
    ],
  },
  {
    key: 'p-kk-2',
    community: 'kedarkantha-club',
    author: 'the_slow_trekker',
    hoursAgo: 22,
    flair: 'Tips',
    title: 'Gear that actually mattered (and 3 things I wasted money on)',
    body: 'Mattered: two thermal layers, a balaclava, microspikes and trekking poles.\n\nWasted: a cotton hoodie, a 20,000 mAh power bank (the cold drains it anyway) and fancy sunglasses. Rent the rest and save the cash for hot chai.',
    score: 531,
    comments: [
      {
        author: 'rohan_on_wheels',
        hoursAgo: 20,
        text: 'Add a pair of dry socks for sleeping. Game changer.',
      },
      {
        author: 'ananya_clicks',
        hoursAgo: 18,
        text: 'Counterpoint: sunglasses are not optional on the snow. Snow blindness is real.',
      },
    ],
  },
  {
    key: 'p-kk-3',
    community: 'kedarkantha-club',
    author: 'first_timer_vik',
    hoursAgo: 2,
    flair: 'Question',
    title: 'Is Kedarkantha doable in January as a first trek?',
    body: 'I run 5k three times a week but have never been above 3,000 m. Worried about the cold and the altitude. Should I wait for spring?',
    score: 214,
    comments: [
      {
        author: 'arjun_treks',
        hoursAgo: 1,
        text: 'Very doable. Start fitness work 4 weeks out and drink water like it is your job.',
      },
      {
        author: 'meera.wanders',
        hoursAgo: 1,
        text: 'January is the prettiest month. Just pack properly and listen to your guide.',
      },
    ],
  },
  {
    key: 'p-oh-1',
    community: 'offbeat-himalaya',
    author: 'kinnauri_kabir',
    hoursAgo: 9,
    flair: 'Hidden gem',
    title: 'Kalpa on a weekday: the Kinnaur Kailash view with zero crowd',
    body: 'Walked the old village lanes at golden hour and had the whole ridge to myself. The apple orchards are just turning and the temple bells carry across the valley.',
    score: 689,
    comments: [
      {
        author: 'solo_sneha',
        hoursAgo: 8,
        text: 'Adding this to my October list. Any homestay you would recommend?',
      },
      {
        author: 'kinnauri_kabir',
        hoursAgo: 7,
        text: 'Ask for Tashi’s place near the Narayan Nagini temple. Dinner included.',
      },
    ],
  },
  {
    key: 'p-oh-2',
    community: 'offbeat-himalaya',
    author: 'budget_baba',
    hoursAgo: 30,
    flair: 'Tips',
    title: '9 days, Chitkul to Kaza by bus and shared taxi, ₹14k all in',
    body: 'Chitkul, Nako, Tabo, Kaza, on public transport with homestays only. Full day-by-day costs in the comments if anyone wants the sheet.',
    score: 457,
    comments: [
      {
        author: 'solo_sneha',
        hoursAgo: 28,
        text: 'Yes please, drop the sheet!',
      },
    ],
  },
  {
    key: 'p-oh-3',
    community: 'offbeat-himalaya',
    author: 'curious_chirag',
    hoursAgo: 12,
    flair: 'Question',
    title: 'Munsiyari in the off-season: worth the long drive?',
    body: 'Thinking of going in late November. Are the Panchachuli views still clear, and are homestays open?',
    score: 188,
    comments: [
      {
        author: 'pahadi_priya',
        hoursAgo: 10,
        text: 'November is perfect. Crisp mornings and the peaks are sharp.',
      },
    ],
  },
  {
    key: 'p-st-1',
    community: 'solo-trippies',
    author: 'solo_sneha',
    hoursAgo: 6,
    flair: 'Tips',
    title: 'Three weeks solo across Uttarakhand: what I would tell my past self',
    body: 'Book the first night, not the whole trip. Share your live location with one person. Talk to the homestay host, they know the safest shortcuts and the best food.\n\nAnd go slower than you think you should.',
    score: 1204,
    comments: [
      {
        author: 'meera.wanders',
        hoursAgo: 5,
        text: 'The point about the first night only is gold. Saved this post.',
      },
      {
        author: 'first_timer_vik',
        hoursAgo: 4,
        text: 'Needed to read this before my first solo trip next month. Thank you!',
      },
    ],
  },
  {
    key: 'p-st-2',
    community: 'solo-trippies',
    author: 'rishikesh_rohit',
    hoursAgo: 3,
    flair: 'Meet-up',
    title: 'Rishikesh meet-up this Saturday: chai by the Ganga at 5 pm',
    body: 'Casual hangout for anyone passing through. No agenda, just chai, stories and trip swaps. Comment if you are in.',
    score: 356,
    comments: [
      {
        author: 'solo_sneha',
        hoursAgo: 2,
        text: 'In! Coming from Dehradun, see you there.',
      },
    ],
  },
  {
    key: 'p-st-3',
    community: 'solo-trippies',
    author: 'backpack_bhavna',
    hoursAgo: 40,
    flair: 'Question',
    title: 'Hostels in Kasol that are not just party central?',
    body: 'Looking for somewhere calm with a good common area to meet people. Preferably near the river.',
    score: 142,
    comments: [
      {
        author: 'budget_baba',
        hoursAgo: 38,
        text: 'Try the ones in Chalal. Quieter, and a short riverside walk away.',
      },
    ],
  },
  {
    key: 'p-sr-1',
    community: 'spiti-riders',
    author: 'rohan_on_wheels',
    hoursAgo: 7,
    flair: 'Tips',
    title: 'Manali to Kaza via Kunzum: road conditions right now',
    body: 'Rohtang side is smooth till Gramphoo, then loose gravel for about 40 km. Water crossings after Batal are shallow in the morning and ankle-deep by afternoon. Start early.',
    score: 774,
    comments: [
      {
        author: 'curious_chirag',
        hoursAgo: 6,
        text: 'Thanks. Is Kunzum open to cars as well?',
      },
    ],
  },
  {
    key: 'p-sr-2',
    community: 'spiti-riders',
    author: 'moto_mandeep',
    hoursAgo: 52,
    flair: 'Question',
    title: 'Luggage setup for 10 days on a Himalayan 411?',
    body: 'Saddlebags plus a tail bag, or two soft panniers? Trying to keep it under 18 kg.',
    score: 203,
    comments: [
      {
        author: 'rohan_on_wheels',
        hoursAgo: 50,
        text: 'Soft panniers plus a dry bag on the pillion seat. Keeps the weight low.',
      },
    ],
  },
  {
    key: 'p-hh-1',
    community: 'homestay-hunters',
    author: 'pahadi_priya',
    hoursAgo: 14,
    flair: 'Hidden gem',
    title: 'Tiny homestay above Munsiyari, ₹900 a night, best rajma ever',
    body: 'Two rooms, a wood stove and a host who insists you eat second helpings. The Panchachuli view from the porch is unreal.',
    score: 612,
    comments: [
      {
        author: 'kinnauri_kabir',
        hoursAgo: 12,
        text: 'Name and number please! This is exactly what I want.',
      },
    ],
  },
  {
    key: 'p-hh-2',
    community: 'homestay-hunters',
    author: 'cafe_crawler',
    hoursAgo: 60,
    flair: 'Tips',
    title: 'My top 5 hidden cafés in Jibhi and Tirthan',
    body: 'Cafés in apple orchards, one inside a 100-year-old wooden house. Full list with what to order is in the comments.',
    score: 391,
    comments: [
      {
        author: 'solo_sneha',
        hoursAgo: 58,
        text: 'Saving this for my trip next week!',
      },
    ],
  },
  {
    key: 'p-mt-1',
    community: 'monsoon-trails',
    author: 'ananya_clicks',
    hoursAgo: 18,
    flair: 'Photo',
    title: 'Valley of Flowers in full bloom, first week of August',
    body: 'Walked in from Ghangaria at 7 am and had the meadow nearly to ourselves. The pink balsam was everywhere.',
    score: 953,
    comments: [
      {
        author: 'meera.wanders',
        hoursAgo: 16,
        text: 'Stunning. What lens was this?',
      },
    ],
  },
  {
    key: 'p-mt-2',
    community: 'monsoon-trails',
    author: 'wet_socks_wanderer',
    hoursAgo: 80,
    flair: 'Question',
    title: 'Leeches on the Hemkund trail: what actually worked for you?',
    body: 'Salt, tobacco or just long socks? I have heard all the folk remedies.',
    score: 167,
    comments: [
      {
        author: 'arjun_treks',
        hoursAgo: 78,
        text: 'Long socks tucked over your trousers, plus a little salt on the shoes.',
      },
    ],
  },
  {
    key: 'p-fh-1',
    community: 'frames-himalaya',
    author: 'ananya_clicks',
    hoursAgo: 10,
    flair: 'Photo',
    title: 'Blue hour over the Garhwal ridges',
    body: 'Shot just before sunrise, 35 mm at f/8, three bracketed exposures. The mist rolled in for about two minutes.',
    score: 1120,
    comments: [
      {
        author: 'solo_sneha',
        hoursAgo: 9,
        text: 'The layers of blue are so calm. Wallpaper material.',
      },
    ],
  },
  {
    key: 'p-fh-2',
    community: 'frames-himalaya',
    author: 'lens_and_lakes',
    hoursAgo: 36,
    flair: 'Tips',
    title: 'Shooting sunrise at Munsiyari: settings that worked for Panchachuli',
    body: 'Tripod, f/11, ISO 100, and wait for the first light to hit the tips. Bracket the exposure, the sky will fool your meter.',
    score: 478,
    comments: [
      {
        author: 'curious_chirag',
        hoursAgo: 34,
        text: 'Thank you! Going in November with exactly this plan.',
      },
    ],
  },
];
