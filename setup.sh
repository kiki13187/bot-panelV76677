#!/bin/bash

# Visual Bot Panel Setup Script
# Version 1.0.0

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
PURPLE='\033[0;35m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Banner
clear
echo -e "${PURPLE}"
echo "  ____          _     _____                      _"
echo " |  _ \        | |   |  __ \                    | |"
echo " | |_) |  ___  | |_  | |__) | __ _  _ __    ___ | |"
echo " |  _ <  / _ \ | __| |  ___/ / _\` || '_ \  / _ \| |"
echo " | |_) || (_) || |_  | |    | (_| || | | ||  __/| |"
echo " |____/  \___/  \__| |_|     \__,_||_| |_| \___||_|"
echo -e "${NC}"
echo -e "${CYAN} >>> VPS Professional Installation System <<< ${NC}"
echo ""

# Functions
print_status() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Check root
if [ "$EUID" -ne 0 ]; then
  print_error "S'il vous plaît, lancez ce script en tant que root ou avec sudo."
  exit 1
fi

# Step 1: Dependencies
print_status "Mise à jour des paquets et installation des dépendances..."
apt-get update -y > /dev/null
apt-get install -y curl build-essential python3 python3-pip python3-venv git > /dev/null

# Step 2: Node.js
if ! command -v node &> /dev/null; then
    print_status "Installation de Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - > /dev/null
    apt-get install -y nodejs > /dev/null
fi

# Step 3: PM2
if ! command -v pm2 &> /dev/null; then
    print_status "Installation de PM2..."
    npm install -g pm2 > /dev/null
fi

# Step 4: App Setup
print_status "Configuration de l'application..."
if [ ! -d "/opt/bot-panel" ]; then
    mkdir -p /opt/bot-panel
fi

# Copy files (assuming current dir is the repo)
cp -r . /opt/bot-panel/
cd /opt/bot-panel

# Install npm packages
print_status "Installation des modules Node.js..."
npm install --omit=dev > /dev/null

# Step 5: Environment Variables
if [ ! -f ".env" ]; then
    print_status "Configuration du fichier .env..."
    read -p "Entrez le mot de passe Admin voulu: " admin_pass
    read -p "Entrez une clé secrète de session (laissez vide pour auto): " session_secret
    
    if [ -z "$session_secret" ]; then
        session_secret=$(cat /dev/urandom | tr -dc 'a-zA-Z0-9' | fold -w 32 | head -n 1)
    fi
    
    cat > .env << EOF
ADMIN_USERNAME="admin"
ADMIN_PASSWORD="$admin_pass"
SESSION_SECRET="$session_secret"
ENCRYPTION_KEY="$(cat /dev/urandom | tr -dc 'a-f0-9' | fold -w 32 | head -n 1)"
PORT=3000
NODE_ENV=production
EOF
fi

# Step 6: Systemd Service
print_status "Création du service Systemd..."
cat > /etc/systemd/system/bot-panel.service << EOF
[Unit]
Description=Bot Panel Server
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/bot-panel
ExecStart=/usr/bin/npm start
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable bot-panel > /dev/null
systemctl start bot-panel

# Final Message
echo ""
echo -e "${GREEN}====================================================${NC}"
echo -e "         INSTALLATION TERMINÉE AVEC SUCCÈS"
echo -e "${GREEN}====================================================${NC}"
echo ""
echo -e "Accès au Panel: ${CYAN}http://$(curl -s https://ifconfig.me):3000${NC}"
echo -e "Identifiants: ${YELLOW}admin / (celui que vous avez choisi)${NC}"
echo ""
echo -e "Commandes utiles:"
echo -e "- Status: ${CYAN}systemctl status bot-panel${NC}"
echo -e "- Logs: ${CYAN}journalctl -u bot-panel -f${NC}"
echo ""
echo -e "${PURPLE}Merci d'avoir choisi Bot Panel !${NC}"
