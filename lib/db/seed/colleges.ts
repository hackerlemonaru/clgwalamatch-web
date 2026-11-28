/**
 * Seed list: the colleges a student can pick from at signup.
 * `metro` is the discovery bucket (same metro = eligible).
 * IDs are assigned by position, so order is stable — append, never insert.
 */
type Row = [name: string, city: string, state: string, metro: string, students: number];

const RAW: Row[] = [
  // --- IITs (1-20) ---
  ["IIT Delhi", "New Delhi", "Delhi", "Delhi NCR", 9000],
  ["IIT Bombay", "Mumbai", "Maharashtra", "Mumbai", 10000],
  ["IIT Madras", "Chennai", "Tamil Nadu", "Chennai", 9500],
  ["IIT Kanpur", "Kanpur", "Uttar Pradesh", "Kanpur", 8000],
  ["IIT Kharagpur", "Kharagpur", "West Bengal", "Kolkata", 11000],
  ["IIT Roorkee", "Roorkee", "Uttarakhand", "Dehradun", 8500],
  ["IIT Guwahati", "Guwahati", "Assam", "Guwahati", 7000],
  ["IIT Hyderabad", "Hyderabad", "Telangana", "Hyderabad", 6000],
  ["IIT (BHU) Varanasi", "Varanasi", "Uttar Pradesh", "Varanasi", 8000],
  ["IIT Indore", "Indore", "Madhya Pradesh", "Indore", 3000],
  ["IIT Gandhinagar", "Gandhinagar", "Gujarat", "Ahmedabad", 3000],
  ["IIT Bhubaneswar", "Bhubaneswar", "Odisha", "Bhubaneswar", 3500],
  ["IIT Patna", "Patna", "Bihar", "Patna", 3000],
  ["IIT Ropar", "Rupnagar", "Punjab", "Chandigarh", 2600],
  ["IIT Mandi", "Mandi", "Himachal Pradesh", "Chandigarh", 2200],
  ["IIT Jodhpur", "Jodhpur", "Rajasthan", "Jaipur", 2800],
  ["IIT Tirupati", "Tirupati", "Andhra Pradesh", "Tirupati", 2000],
  ["IIT Palakkad", "Palakkad", "Kerala", "Kochi", 1800],
  ["IIT (ISM) Dhanbad", "Dhanbad", "Jharkhand", "Dhanbad", 6500],
  ["IIT Bhilai", "Bhilai", "Chhattisgarh", "Raipur", 1500],

  // --- NITs (21-38) ---
  ["NIT Tiruchirappalli", "Tiruchirappalli", "Tamil Nadu", "Trichy", 7000],
  ["NIT Karnataka Surathkal", "Mangaluru", "Karnataka", "Mangaluru", 6000],
  ["NIT Warangal", "Warangal", "Telangana", "Warangal", 6000],
  ["NIT Calicut", "Kozhikode", "Kerala", "Kozhikode", 5500],
  ["NIT Rourkela", "Rourkela", "Odisha", "Rourkela", 5000],
  ["MNNIT Allahabad", "Prayagraj", "Uttar Pradesh", "Prayagraj", 4500],
  ["VNIT Nagpur", "Nagpur", "Maharashtra", "Nagpur", 4000],
  ["SVNIT Surat", "Surat", "Gujarat", "Surat", 3500],
  ["MNIT Jaipur", "Jaipur", "Rajasthan", "Jaipur", 4000],
  ["MANIT Bhopal", "Bhopal", "Madhya Pradesh", "Bhopal", 4000],
  ["NIT Delhi", "New Delhi", "Delhi", "Delhi NCR", 1200],
  ["NIT Kurukshetra", "Kurukshetra", "Haryana", "Chandigarh", 3500],
  ["NIT Hamirpur", "Hamirpur", "Himachal Pradesh", "Chandigarh", 3000],
  ["NIT Patna", "Patna", "Bihar", "Patna", 2500],
  ["NIT Raipur", "Raipur", "Chhattisgarh", "Raipur", 3000],
  ["NIT Agartala", "Agartala", "Tripura", "Agartala", 2000],
  ["NIT Silchar", "Silchar", "Assam", "Silchar", 2200],
  ["NIT Meghalaya", "Shillong", "Meghalaya", "Shillong", 900],

  // --- IIITs, BITS, VIT, SRM, Manipal, Amity (39-52) ---
  ["IIIT Hyderabad", "Hyderabad", "Telangana", "Hyderabad", 5000],
  ["IIIT Delhi", "New Delhi", "Delhi", "Delhi NCR", 3000],
  ["IIIT Bangalore", "Bengaluru", "Karnataka", "Bengaluru", 2000],
  ["IIIT Allahabad", "Prayagraj", "Uttar Pradesh", "Prayagraj", 2500],
  ["ABV-IIITM Gwalior", "Gwalior", "Madhya Pradesh", "Gwalior", 1200],
  ["IIIT Jabalpur", "Jabalpur", "Madhya Pradesh", "Jabalpur", 1000],
  ["BITS Pilani", "Pilani", "Rajasthan", "Jaipur", 8000],
  ["BITS Pilani Goa", "Zuarinagar", "Goa", "Goa", 3500],
  ["BITS Pilani Hyderabad", "Hyderabad", "Telangana", "Hyderabad", 4000],
  ["VIT Vellore", "Vellore", "Tamil Nadu", "Vellore", 20000],
  ["VIT Chennai", "Chennai", "Tamil Nadu", "Chennai", 12000],
  ["SRM Institute Kattankulathur", "Chengalpattu", "Tamil Nadu", "Chennai", 25000],
  ["Manipal Institute of Technology", "Manipal", "Karnataka", "Manipal", 12000],
  ["Amity University Noida", "Noida", "Uttar Pradesh", "Delhi NCR", 20000],

  // --- Delhi + core engineering (53-60) ---
  ["Delhi Technological University", "New Delhi", "Delhi", "Delhi NCR", 15000],
  ["Netaji Subhas University of Technology", "New Delhi", "Delhi", "Delhi NCR", 9000],
  ["Jadavpur University", "Kolkata", "West Bengal", "Kolkata", 12000],
  ["Anna University", "Chennai", "Tamil Nadu", "Chennai", 18000],
  ["PSG College of Technology", "Coimbatore", "Tamil Nadu", "Coimbatore", 8000],
  ["College of Engineering Guindy", "Chennai", "Tamil Nadu", "Chennai", 9000],
  ["Thapar Institute of Engineering", "Patiala", "Punjab", "Chandigarh", 10000],
  ["Punjab Engineering College", "Chandigarh", "Chandigarh", "Chandigarh", 4000],

  // --- Bengaluru (61-70) ---
  ["RV College of Engineering", "Bengaluru", "Karnataka", "Bengaluru", 7000],
  ["PES University", "Bengaluru", "Karnataka", "Bengaluru", 12000],
  ["BMS College of Engineering", "Bengaluru", "Karnataka", "Bengaluru", 6000],
  ["M S Ramaiah Institute of Technology", "Bengaluru", "Karnataka", "Bengaluru", 6000],
  ["Dayananda Sagar College of Engineering", "Bengaluru", "Karnataka", "Bengaluru", 8000],
  [
    "University Visvesvaraya College of Engineering",
    "Bengaluru",
    "Karnataka",
    "Bengaluru",
    4000,
  ],
  ["Christ University", "Bengaluru", "Karnataka", "Bengaluru", 20000],
  ["St. Joseph's College", "Bengaluru", "Karnataka", "Bengaluru", 5000],
  ["Mount Carmel College", "Bengaluru", "Karnataka", "Bengaluru", 4000],
  ["Jain University", "Bengaluru", "Karnataka", "Bengaluru", 12000],

  // --- Pune and Mumbai (71-82) ---
  ["COEP Technological University", "Pune", "Maharashtra", "Pune", 5000],
  ["Vishwakarma Institute of Technology", "Pune", "Maharashtra", "Pune", 6000],
  ["Symbiosis Institute of Technology", "Pune", "Maharashtra", "Pune", 4000],
  ["Pune Institute of Computer Technology", "Pune", "Maharashtra", "Pune", 3000],
  ["Sinhgad College of Engineering", "Pune", "Maharashtra", "Pune", 6000],
  ["Fergusson College", "Pune", "Maharashtra", "Pune", 8000],
  ["Veermata Jijabai Technological Institute", "Mumbai", "Maharashtra", "Mumbai", 5000],
  ["Sardar Patel Institute of Technology", "Mumbai", "Maharashtra", "Mumbai", 3000],
  ["K J Somaiya College of Engineering", "Mumbai", "Maharashtra", "Mumbai", 4000],
  ["Dwarkadas J Sanghvi College of Engineering", "Mumbai", "Maharashtra", "Mumbai", 5000],
  ["St. Xavier's College Mumbai", "Mumbai", "Maharashtra", "Mumbai", 6000],
  [
    "Narsee Monjee College of Commerce and Economics",
    "Mumbai",
    "Maharashtra",
    "Mumbai",
    7000,
  ],

  // --- More Mumbai, Pune, Kolkata (83-92) ---
  ["Mithibai College", "Mumbai", "Maharashtra", "Mumbai", 8000],
  ["Jai Hind College", "Mumbai", "Maharashtra", "Mumbai", 6000],
  ["H R College of Commerce and Economics", "Mumbai", "Maharashtra", "Mumbai", 7000],
  ["NMIMS Mumbai", "Mumbai", "Maharashtra", "Mumbai", 9000],
  ["Symbiosis College of Arts and Commerce", "Pune", "Maharashtra", "Pune", 6000],
  ["Scottish Church College", "Kolkata", "West Bengal", "Kolkata", 3000],
  ["St. Xavier's College Kolkata", "Kolkata", "West Bengal", "Kolkata", 4000],
  ["Presidency University", "Kolkata", "West Bengal", "Kolkata", 3500],
  ["Loreto College", "Kolkata", "West Bengal", "Kolkata", 2500],
  ["Heritage Institute of Technology", "Kolkata", "West Bengal", "Kolkata", 4000],

  // --- Delhi University (93-102) ---
  ["Hansraj College", "New Delhi", "Delhi", "Delhi NCR", 5000],
  ["St. Stephen's College", "New Delhi", "Delhi", "Delhi NCR", 2000],
  ["Shri Ram College of Commerce", "New Delhi", "Delhi", "Delhi NCR", 3000],
  ["Hindu College", "New Delhi", "Delhi", "Delhi NCR", 4000],
  ["Lady Shri Ram College for Women", "New Delhi", "Delhi", "Delhi NCR", 3000],
  ["Miranda House", "New Delhi", "Delhi", "Delhi NCR", 3000],
  ["Kirori Mal College", "New Delhi", "Delhi", "Delhi NCR", 4000],
  ["Jamia Millia Islamia", "New Delhi", "Delhi", "Delhi NCR", 12000],
  ["Jamia Hamdard", "New Delhi", "Delhi", "Delhi NCR", 6000],
  ["Ambedkar University Delhi", "New Delhi", "Delhi", "Delhi NCR", 3000],

  // --- North and central India universities (103-112) ---
  ["Banaras Hindu University", "Varanasi", "Uttar Pradesh", "Varanasi", 25000],
  ["Aligarh Muslim University", "Aligarh", "Uttar Pradesh", "Aligarh", 20000],
  ["University of Lucknow", "Lucknow", "Uttar Pradesh", "Lucknow", 15000],
  ["Babu Banarasi Das University", "Lucknow", "Uttar Pradesh", "Lucknow", 8000],
  ["Panjab University", "Chandigarh", "Chandigarh", "Chandigarh", 12000],
  ["Guru Nanak Dev University", "Amritsar", "Punjab", "Amritsar", 10000],
  ["Lovely Professional University", "Phagwara", "Punjab", "Jalandhar", 30000],
  ["Chandigarh University", "Mohali", "Punjab", "Chandigarh", 25000],
  ["University of Hyderabad", "Hyderabad", "Telangana", "Hyderabad", 6000],
  ["Osmania University", "Hyderabad", "Telangana", "Hyderabad", 12000],

  // --- South India (113-120) ---
  [
    "Jawaharlal Nehru Technological University Hyderabad",
    "Hyderabad",
    "Telangana",
    "Hyderabad",
    10000,
  ],
  ["Andhra University", "Visakhapatnam", "Andhra Pradesh", "Visakhapatnam", 12000],
  ["GITAM University", "Visakhapatnam", "Andhra Pradesh", "Visakhapatnam", 8000],
  ["K L University", "Vijayawada", "Andhra Pradesh", "Vijayawada", 12000],
  ["Amrita Vishwa Vidyapeetham", "Coimbatore", "Tamil Nadu", "Coimbatore", 12000],
  ["SSN College of Engineering", "Chennai", "Tamil Nadu", "Chennai", 3500],
  ["Thiagarajar College of Engineering", "Madurai", "Tamil Nadu", "Madurai", 4000],
  ["Nirma University", "Ahmedabad", "Gujarat", "Ahmedabad", 8000],
];

export type CollegeSeed = {
  id: number;
  name: string;
  city: string;
  state: string;
  metro: string;
  studentsApprox: number;
  verified: boolean;
};

export const COLLEGES: CollegeSeed[] = RAW.map(
  ([name, city, state, metro, studentsApprox], index) => ({
    id: index + 1,
    name,
    city,
    state,
    metro,
    studentsApprox,
    verified: true,
  }),
);

/** Distinct metro buckets, useful for filters and seed sanity checks. */
export const METROS: string[] = [...new Set(COLLEGES.map((c) => c.metro))].sort();
