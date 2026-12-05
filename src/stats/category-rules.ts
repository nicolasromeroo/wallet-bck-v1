import { CATEGORIES, ExpenseCategory, PredictionResult } from './stats.types';

/**
 * Clasificación por palabras clave (instantánea, sin red). La clasificación con
 * IA real (historial del usuario + LLM) vive en AiService.classify.
 */
export function classifyByRules(description: string): PredictionResult {
  const text = description.toLowerCase();

  const rules: Array<{ keywords: string[]; category: ExpenseCategory }> = [
    {
      keywords: [
        'mcdonald',
        'burger',
        'pizza',
        'comida',
        'restaurant',
        'cafe',
        'cafeteria',
        'uber eats',
        'pedidosya',
        'rappi',
        'almuerzo',
        'cena',
        'desayuno',
        'panaderia',
        'parrilla',
        'sushi',
        'bar ',
      ],
      category: 'COMIDA',
    },
    {
      keywords: [
        'mercado',
        'supermercado',
        'carrefour',
        'walmart',
        'jumbo',
        'coto',
        'dia ',
        'almacen',
        'verduleria',
        'fruteria',
        'carniceria',
        'kiosco',
        'despensa',
        'chino',
      ],
      category: 'ALMACEN',
    },
    {
      keywords: [
        'uber',
        'cabify',
        'taxi',
        'didi',
        'remis',
        'nafta',
        'combustible',
        'peaje',
        'estacionamiento',
        'shell',
        'ypf',
        'axion',
      ],
      category: 'UBER',
    },
    {
      keywords: [
        'colectivo',
        'subte',
        'tren',
        'sube',
        'micro',
        'bondi',
        'boleto',
      ],
      category: 'COLECTIVO',
    },
    {
      keywords: [
        'cine',
        'teatro',
        'juego',
        'steam',
        'playstation',
        'xbox',
        'recital',
        'boliche',
        'salida',
        'parque',
      ],
      category: 'ENTRETENIMIENTO',
    },
    {
      keywords: [
        'netflix',
        'spotify',
        'disney',
        'amazon prime',
        'youtube premium',
        'hbo',
        'max',
        'paramount',
        'twitch',
        'suscripcion',
        'membresia',
        'plan mensual',
      ],
      category: 'SUSCRIPCIONES',
    },
    {
      keywords: [
        'farmacia',
        'medico',
        'doctor',
        'clinica',
        'hospital',
        'medicamento',
        'salud',
        'prepaga',
        'obra social',
        'pami',
        'osde',
        'swiss medical',
        'dentista',
        'analisis',
      ],
      category: 'SALUD',
    },
    {
      keywords: [
        'veterinaria',
        'veterinario',
        'mascota',
        'perro',
        'gato',
        'balanceado',
        'petshop',
        'pet shop',
        'alimento para',
      ],
      category: 'MASCOTAS',
    },
    {
      keywords: [
        'libro',
        'curso',
        'universidad',
        'colegio',
        'instituto',
        'educacion',
        'udemy',
        'platzi',
        'coursera',
        'capacitacion',
        'seminario',
        'libreria',
        'apuntes',
      ],
      category: 'EDUCACION',
    },
    {
      keywords: [
        'alquiler',
        'expensas',
        'limpieza',
        'hogar',
        'mueble',
        'ferreteria',
        'decoracion',
        'electrodomestico',
        'sommier',
        'colchon',
      ],
      category: 'HOGAR',
    },
    {
      keywords: [
        'luz',
        'gas',
        'agua',
        'internet',
        'telefono',
        'celular plan',
        'edesur',
        'edenor',
        'metrogas',
        'aysa',
        'telecom',
        'fibertel',
        'movistar',
        'claro',
        'personal',
        'cable',
      ],
      category: 'SERVICIOS',
    },
    {
      keywords: [
        'apple',
        'samsung',
        'computadora',
        'celular',
        'laptop',
        'tablet',
        'electronico',
        'tecnologia',
        'software',
        'mercadolibre',
        'auricular',
        'monitor',
        'teclado',
        'mouse',
      ],
      category: 'TECNOLOGIA',
    },
    {
      keywords: [
        'ropa',
        'zapatilla',
        'zapato',
        'remera',
        'pantalon',
        'campera',
        'indumentaria',
        'nike',
        'adidas',
        'zara',
        'vestido',
        'calzado',
        'jean',
      ],
      category: 'ROPA',
    },
  ];

  for (const rule of rules) {
    if (rule.keywords.some((k) => text.includes(k))) {
      const allProbs = {} as Record<ExpenseCategory, number>;
      CATEGORIES.forEach((c) => {
        allProbs[c] = c === rule.category ? 0.85 : 0.02;
      });
      return {
        categoria: rule.category,
        confidence: 0.85,
        allProbabilities: allProbs,
        source: 'rules',
      };
    }
  }

  const allProbs = {} as Record<ExpenseCategory, number>;
  CATEGORIES.forEach((c) => {
    allProbs[c] = c === 'OTROS' ? 0.5 : 0.07;
  });
  return {
    categoria: 'OTROS',
    confidence: 0.5,
    allProbabilities: allProbs,
    source: 'rules',
  };
}
